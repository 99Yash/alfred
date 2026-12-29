import {
  RELATIONSHIP_FACT_PREFIX,
  splitEmail,
  type ClaimEvidence,
  type ClaimProducer,
} from "@alfred/contracts";
import {
  noteHeaderSchema,
  noteStatementsSchema,
  type NoteStatement,
} from "@alfred/contracts/notes";
import { registrableDomain, thingKey, type ThingKey } from "@alfred/contracts/thing-key";
import type { DbTransaction } from "@alfred/db";
import { createId } from "@alfred/db/helpers";
import { notes, userFacts, type NewNote, type UserFact } from "@alfred/db/schemas";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  readSourceOwnedSignatures,
  resolveCitedSource,
  type CitedSourceProblem,
} from "./note-sources";
import { valueSignature } from "./signature";

/**
 * Carry the claims that the user said or confirmed into Notes (ADR-0137 decision 9,
 * docs/theory/memory.md section 9). The seed script and each write of the memory page use this one
 * rule, so a correction on the page reaches the Note in the same transaction (owner decision,
 * 2026-12-29). It goes away with `user_facts`.
 *
 * A statement keeps no id of its claim. The two match by the subject, the mark, and the words. A
 * statement that matches no claim has a different writer, and this module does not change it.
 */

type Citation = NoteStatement["citations"][number];

type ClaimBlockReason =
  | CitedSourceProblem
  | "value_not_text"
  | "relationship_value_not_known"
  | "address_not_valid"
  | "quote_not_in_message"
  | "web_page_not_citable"
  | "tool_approval_not_citable"
  | "statement_not_valid";

/** The person that a `relationship:<email>` claim is about. */
type Person = { address: string; key: ThingKey };

/** What a claim says. `about` is null when the claim is about the user. */
interface ClaimWords {
  about: Person | null;
  text: string;
  /** The parts of the value that a quote must hold. */
  parts: string[];
  mark: NoteStatement["mark"];
}

type ClaimDisposition =
  | { kind: "blocked"; reason: ClaimBlockReason }
  /** A connected account holds the value, so no Note copies it (memory.md section 3.3 rule 1). */
  | { kind: "source_owned" }
  /** An active statement of a current Note says it already. */
  | { kind: "kept"; about: string | null; statement: NoteStatement }
  | { kind: "added"; about: string | null; statement: NoteStatement };

export interface DisposedClaim {
  claim: UserFact;
  disposition: ClaimDisposition;
}

export interface ClaimNotesPlan {
  userId: string;
  writtenAt: Date;
  /** One for each present claim. */
  claims: DisposedClaim[];
  /** The confirmed claims that are past their end. They do not move. */
  expired: number;
  /** The ids of the statements that stop with their claim. */
  ended: NoteStatement["id"][];
  /** The next version of each Note that changes. */
  versions: Omit<NewNote, "producer">[];
}

const textSchema = z.string().trim().min(1);

const relationshipSchema = z.union([
  textSchema.transform((role) => ({ role, since: undefined })),
  z.strictObject({ role: textSchema, since: textSchema.optional() }),
]);

/**
 * Each claim of the user, oldest first, with its value as Postgres holds it: Drizzle parses a JSON
 * string a second time, so it reads the text "1990" as a number.
 */
async function readClaims(tx: DbTransaction, userId: string): Promise<UserFact[]> {
  const rows = await tx
    .select({
      claim: userFacts,
      text: sql<
        string | null
      >`case jsonb_typeof(${userFacts.value}) when 'string' then ${userFacts.value} #>> '{}' end`,
    })
    .from(userFacts)
    .where(
      and(
        eq(userFacts.userId, userId),
        inArray(userFacts.status, ["confirmed", "rejected", "edited", "superseded", "retired"]),
      ),
    )
    .orderBy(asc(userFacts.createdAt), asc(userFacts.id));

  return rows.map(({ claim, text }) => ({ ...claim, value: text ?? claim.value }));
}

/** The person of a relationship key, or null for an address that the parsers refuse. */
function personOf(key: string): Person | null {
  const email = splitEmail(key.slice(RELATIONSHIP_FACT_PREFIX.length));
  const domain = email && registrableDomain(email.domain);

  if (!domain) return null;
  const address = `${email.localPart}@${email.domain}`;
  const thing = thingKey({ domain, key: address });

  return thing && { address, key: thing };
}

/** The claim in words. It adds nothing to the value. */
function claimWords(claim: UserFact): ClaimWords | { reason: ClaimBlockReason } {
  const mark = claim.author === "user" ? "user_said" : "confirmed";

  if (claim.key.startsWith(RELATIONSHIP_FACT_PREFIX)) {
    const about = personOf(claim.key);

    if (!about) return { reason: "address_not_valid" };
    const value = relationshipSchema.safeParse(claim.value);

    if (!value.success) return { reason: "relationship_value_not_known" };
    const { role, since } = value.data;

    return {
      about,
      text: `Relationship to the user: ${role}${since ? `, since ${since}` : ""}.`,
      parts: since ? [role, since] : [role],
      mark,
    };
  }

  const value = textSchema.safeParse(claim.value);

  if (!value.success) return { reason: "value_not_text" };
  const label = claim.key.replace(/[_:]+/g, " ");

  return {
    about: null,
    text: `${label.charAt(0).toUpperCase()}${label.slice(1)}: ${value.data}.`,
    parts: [value.data],
    mark,
  };
}

/** The words as the message writes them, as whole words. The case and the spaces can differ. */
function quoteOf(message: string, words: string): string | null {
  const pattern = words
    .split(/\s+/)
    .map((word) => RegExp.escape(word))
    .join("\\s+");

  const whole = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${pattern}(?![\\p{L}\\p{M}\\p{N}])`, "iu");

  return whole.exec(message)?.[0] ?? null;
}

/** The Note citations of one evidence link. An old chat link has no quote, so the message gives it. */
async function citationsOf(
  tx: DbTransaction,
  source: { userId: string; writtenAt: Date },
  link: ClaimEvidence,
  parts: readonly string[],
): Promise<Citation[] | { reason: ClaimBlockReason }> {
  if (link.kind === "web_page") return { reason: "web_page_not_citable" };

  if (link.kind === "tool_approval") return { reason: "tool_approval_not_citable" };

  const cited = await resolveCitedSource(tx, { ...source, item: link });

  if (!cited.ok) return { reason: cited.reason };

  if (link.kind !== "chat_message") return [link];
  const quotes = parts.map((part) => quoteOf(cited.userWords ?? "", part));

  return quotes.every((quote) => quote !== null)
    ? quotes.map((quote) => ({ ...link, quote }))
    : { reason: "quote_not_in_message" };
}

/** The new statement of a claim that no current Note says. */
async function statementOf(
  tx: DbTransaction,
  claim: UserFact,
  words: ClaimWords,
  writtenAt: Date,
): Promise<NoteStatement | { reason: ClaimBlockReason }> {
  const citations: Citation[] = [];

  for (const link of claim.evidence) {
    const found = await citationsOf(tx, { userId: claim.userId, writtenAt }, link, words.parts);

    if ("reason" in found) return found;
    citations.push(...found);
  }

  const parsed = noteStatementsSchema.safeParse([
    {
      id: createId("st"),
      text: words.text,
      mark: words.mark,
      state: { status: "active" },
      citations,
      trueFrom: claim.validFrom?.toISOString() ?? null,
      trueUntil: claim.validUntil?.toISOString() ?? null,
    },
  ]);

  return parsed.data?.[0] ?? { reason: "statement_not_valid" };
}

/** One current Note, or the first version of a new one, with the statements of the next version. */
interface Draft {
  about: Person | null;
  current: typeof notes.$inferSelect | null;
  statements: NoteStatement[];
  changed: boolean;
}

/** The active statement of `draft` that says the same as the claim. */
function sameStatement(draft: Draft | undefined, words: ClaimWords): NoteStatement | undefined {
  return draft?.statements.find(
    (one) => one.state.status === "active" && one.mark === words.mark && one.text === words.text,
  );
}

function nextVersion(
  draft: Draft,
  { userId, writtenAt }: { userId: string; writtenAt: Date },
): Omit<NewNote, "producer"> {
  const { about, current } = draft;

  const header = noteHeaderSchema.parse(
    current ??
      (about
        ? { subject: "thing", title: about.address, thingKind: "person", thingKeys: [about.key] }
        : { subject: "user", title: "The user" }),
  );

  return {
    ...header,
    noteId: current?.noteId ?? createId("note"),
    userId,
    version: (current?.version ?? 0) + 1,
    statements: noteStatementsSchema.parse(draft.statements),
    // The start of the transaction can be older than an edit that a lock waited for.
    createdAt: writtenAt,
  };
}

/**
 * Compare the claims of one user with the current Notes. It writes nothing. It holds a lock on the
 * Notes of the user until `tx` ends, so two writers never plan from the same version. Take each
 * lock on `user_facts` before this call.
 */
export async function planClaimNotes(tx: DbTransaction, userId: string): Promise<ClaimNotesPlan> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`claim-notes:${userId}`}, 0))`,
  );

  const writtenAt = new Date();
  const all = await readClaims(tx, userId);
  const confirmed = all.filter((claim) => claim.status === "confirmed");
  // A claim that starts in the future moves too: `trueFrom` keeps its start.
  const present = confirmed.filter((claim) => !claim.validUntil || claim.validUntil > writtenAt);

  const drafts: Draft[] = (
    await tx
      .select()
      .from(notes)
      .where(and(eq(notes.userId, userId), isNull(notes.supersededAt)))
  ).map((current) => ({
    about: null,
    current,
    statements: noteStatementsSchema.parse(current.statements),
    changed: false,
  }));

  const draftOf = (about: Person | null): Draft | undefined =>
    drafts.find((draft) => {
      if (!draft.current) return draft.about?.address === about?.address;

      return about
        ? draft.current.thingKeys.some(
            (key) => key.domain === about.key.domain && key.key === about.key.key,
          )
        : draft.current.subject === "user";
    });

  const claims: DisposedClaim[] = [];
  const said = new Set<NoteStatement["id"]>();
  let sourceOwned: ReadonlySet<string> | null = null;

  for (const claim of present) {
    const words = claimWords(claim);

    if ("reason" in words) {
      claims.push({ claim, disposition: { kind: "blocked", reason: words.reason } });
      continue;
    }

    const about = words.about?.address ?? null;
    let draft = draftOf(words.about);
    const kept = sameStatement(draft, words);

    if (kept) {
      said.add(kept.id);
      claims.push({ claim, disposition: { kind: "kept", about, statement: kept } });
      continue;
    }

    sourceOwned ??= await readSourceOwnedSignatures(tx, userId);
    const owned = sourceOwned;

    // An account belongs to the user, so it says nothing about a different person.
    if (!words.about && words.parts.some((part) => owned.has(valueSignature(part)))) {
      claims.push({ claim, disposition: { kind: "source_owned" } });
      continue;
    }

    const statement = await statementOf(tx, claim, words, writtenAt);

    if ("reason" in statement) {
      claims.push({ claim, disposition: { kind: "blocked", reason: statement.reason } });
      continue;
    }

    if (!draft) {
      draft = { about: words.about, current: null, statements: [], changed: true };
      drafts.push(draft);
    }

    draft.statements.push(statement);
    draft.changed = true;
    said.add(statement.id);
    claims.push({ claim, disposition: { kind: "added", about, statement } });
  }

  const ended: NoteStatement["id"][] = [];

  // The newest first: two old claims can say the same, and the last act of the user decides.
  for (const claim of all.filter((one) => one.status !== "confirmed").toReversed()) {
    const words = claimWords(claim);

    if ("reason" in words) continue;
    const draft = draftOf(words.about);
    const statement = sameStatement(draft, words);

    if (!draft || !statement || said.has(statement.id)) continue;

    const state = endOf(claim, claims, draft);
    draft.statements = draft.statements.map((one) =>
      one.id === statement.id ? { ...one, state } : one,
    );
    draft.changed = true;
    ended.push(statement.id);
  }

  return {
    userId,
    writtenAt,
    claims,
    expired: confirmed.length - present.length,
    ended,
    versions: drafts
      .filter((draft) => draft.changed)
      .map((draft) => nextVersion(draft, { userId, writtenAt })),
  };
}

/** Why the statement of an ended claim stops. */
function endOf(
  claim: UserFact,
  present: readonly DisposedClaim[],
  draft: Draft,
): NoteStatement["state"] {
  if (claim.status === "rejected") return { status: "rejected" };

  // An edit that also replaces a conflicting claim links to that claim only, so the key is the
  // second way to the claim that replaces this one.
  const next =
    present.find((one) => one.claim.supersedesId === claim.id) ??
    present.findLast((one) => one.disposition.kind === "added" && one.claim.key === claim.key);

  const by =
    next && (next.disposition.kind === "added" || next.disposition.kind === "kept")
      ? next.disposition.statement.id
      : null;

  return by && draft.statements.some((one) => one.id === by)
    ? { status: "superseded", by }
    : { status: "retired", reason: `claim_${claim.status}` };
}

/** Write the versions of a plan, in the transaction that made it. */
export async function writeClaimNotes(
  tx: DbTransaction,
  { userId, writtenAt, versions }: ClaimNotesPlan,
  producer: ClaimProducer,
): Promise<void> {
  if (versions.length === 0) return;

  await tx
    .update(notes)
    .set({ supersededAt: writtenAt })
    .where(
      and(
        eq(notes.userId, userId),
        isNull(notes.supersededAt),
        inArray(
          notes.noteId,
          versions.map((version) => version.noteId),
        ),
      ),
    );

  await tx.insert(notes).values(versions.map((version) => ({ ...version, producer })));
}
