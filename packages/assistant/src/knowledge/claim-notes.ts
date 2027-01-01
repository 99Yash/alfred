import {
  assertNever,
  canonicalizeFactKey,
  RELATIONSHIP_FACT_PREFIX,
  splitEmail,
  toDisplayText,
  wordsKey,
} from "@alfred/contracts";
import {
  FORGOTTEN_REASON,
  noteHeaderSchema,
  noteStatementSchema,
  noteStatementsSchema,
  type NoteHeader,
  type NoteStatement,
} from "@alfred/contracts/notes";
import { registrableDomain, thingKey, type ThingKey } from "@alfred/contracts/thing-key";
import type { DbTransaction } from "@alfred/db";
import { createId } from "@alfred/db/helpers";
import { notes, userFacts, type NewNote, type Note, type UserFact } from "@alfred/db/schemas";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { isSettingClaimKey } from "./claim-settings";
import { isSingleValuedKey } from "./fact-policy";
import {
  readAccountRelations,
  resolveCitedSources,
  type CitableItem,
  type CitedSource,
  type CitedSourceProblem,
} from "./note-sources";
import {
  latestPins,
  livePins,
  lockNotes,
  readWriteTime,
  unlessInvalid,
  type NoteVersions,
} from "./note-versions";

/**
 * Carry the claims that the user said or confirmed into Notes (ADR-0137 decision 9,
 * docs/theory/memory.md section 9). The seed script uses this rule, and so does a confirm or a
 * reject of a proposal on the memory page. An act on a statement goes to `note-writes.ts`, which
 * also ends the claim of that statement, so this rule never brings it back. It goes away with
 * `user_facts`.
 *
 * A statement keeps the id of its claim, so an act of the user on a claim reaches exactly the
 * statement of that claim. The words cannot do it: a user can say A, then B, then A again. A
 * statement with no `claimId` has a different writer, and this module does not change it.
 *
 * Only a claim that was confirmed has a statement. A rejection of that claim on the page means
 * "forget it", not "it is false" (owner decision, 2026-12-30). A rejected proposal has no statement,
 * and `rejected_inferences` keeps the act.
 */

type Citation = NoteStatement["citations"][number];

type ClaimBlockReason =
  | CitedSourceProblem
  | "value_not_text"
  | "relationship_value_not_known"
  | "address_not_valid"
  | "quote_not_in_message"
  | "tool_approval_not_citable"
  | "statement_not_valid"
  /** The current Note of the subject does not parse, so no next version can start from it. */
  | "note_not_valid";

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
  /** A connected account or a setting holds the value, so no Note copies it (memory.md section 3.3). */
  | { kind: "source_owned" }
  /** An active statement of a current Note carries it already. Its citations can change. */
  | { kind: "kept"; about: string | null; statement: NoteStatement }
  | { kind: "added"; about: string | null; statement: NoteStatement };

export interface DisposedClaim {
  claim: UserFact;
  disposition: ClaimDisposition;
  /** The value has the text of a connected account, but the key does not name that account. */
  sameTextAsAccount: boolean;
}

export interface ClaimNotesPlan extends NoteVersions {
  /** One for each present claim. */
  claims: DisposedClaim[];
  /** The confirmed claims that are past their end. They do not move. */
  expired: number;
  /**
   * The ids of the statements with a new end: their claim ended, or a source owns the value now. A
   * statement that ended before is here again when the user tells Alfred to forget it.
   */
  ended: NoteStatement["id"][];
}

const textSchema = z.string().trim().min(1);

const relationshipSchema = z.union([
  textSchema.transform((role) => ({ role, since: undefined })),
  z.strictObject({ role: textSchema, since: textSchema.optional() }),
]);

/** Each claim of the user that has or had a statement, oldest first. */
async function readClaims(tx: DbTransaction, userId: string): Promise<UserFact[]> {
  return tx
    .select()
    .from(userFacts)
    .where(
      and(
        eq(userFacts.userId, userId),
        inArray(userFacts.status, ["confirmed", "rejected", "edited", "superseded", "retired"]),
      ),
    )
    .orderBy(asc(userFacts.createdAt), asc(userFacts.id));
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

/** The fixed words before the role in a relationship statement. A search does not read them. */
export const RELATIONSHIP_LABEL = "Relationship to the user: ";

/** The claim in words. It adds nothing to the value. */
function claimWords(
  claim: Pick<UserFact, "key" | "value" | "author">,
): ClaimWords | { reason: ClaimBlockReason } {
  const mark = claim.author === "user" ? "user_said" : "confirmed";

  if (claim.key.startsWith(RELATIONSHIP_FACT_PREFIX)) {
    const about = personOf(claim.key);

    if (!about) return { reason: "address_not_valid" };
    const value = relationshipSchema.safeParse(claim.value);

    if (!value.success) return { reason: "relationship_value_not_known" };
    const { role, since } = value.data;

    return {
      about,
      text: `${RELATIONSHIP_LABEL}${role}${since ? `, since ${since}` : ""}.`,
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

/** A claim that waits for the user, in the words that its statement would have. */
export function proposalText(claim: Pick<UserFact, "key" | "value" | "author">): {
  about: string | null;
  text: string;
} {
  const words = claimWords(claim);

  return "reason" in words
    ? { about: null, text: `${claim.key}: ${toDisplayText(claim.value)}` }
    : { about: words.about?.address ?? null, text: words.text };
}

/** True when the Note is about the same subject as a claim: the user, or the person. */
const isNoteAbout = (note: Pick<Note, "subject" | "thingKeys">, about: Person | null): boolean =>
  about
    ? note.thingKeys.some((key) => key.domain === about.key.domain && key.key === about.key.key)
    : note.subject === "user";

/**
 * True when the Note of the subject has the words of this claim as a statement that stops a proposal.
 * The user can edit a statement, and the new words have no claim. So `rejected_inferences` does not
 * know them, and the words are the only identity that stays. These statements stop a proposal:
 *
 * - one that holds: the proposal is a duplicate;
 * - one that the user rejected, or told Alfred to forget;
 * - one that the user replaced with an edit.
 *
 * A statement that a newer claim replaced does not stop one: the old value can be true again. A Note
 * that is not valid stops each proposal about its subject, because it can hold such an act. Hold
 * {@link lockNotes}, so no act of the user comes between this read and the write.
 */
export async function noteStopsProposal(
  tx: DbTransaction,
  userId: string,
  claim: Pick<UserFact, "key" | "value" | "author">,
): Promise<boolean> {
  const words = claimWords(claim);

  if ("reason" in words) return false;

  const current = await tx
    .select()
    .from(notes)
    .where(
      and(
        eq(notes.userId, userId),
        isNull(notes.supersededAt),
        eq(notes.subject, words.about ? "thing" : "user"),
      ),
    );

  const note = current.find((row) => isNoteAbout(row, words.about));

  if (!note) return false;
  const statements = await unlessInvalid(note, () => noteStatementsSchema.parse(note.statements));

  if (!statements) return true;
  const now = new Date();

  const isEdit = (id: NoteStatement["id"]): boolean =>
    statements.some(
      (one) =>
        one.id === id &&
        one.citations.some((cited) => cited.kind === "user_edit" && cited.action === "edit"),
    );

  const stops = ({ state, trueUntil }: NoteStatement): boolean => {
    switch (state.status) {
      case "active":
        return trueUntil === null || new Date(trueUntil) > now;
      case "rejected":
        return true;
      case "retired":
        return state.reason === FORGOTTEN_REASON;
      case "superseded":
        return isEdit(state.by);
      default:
        return assertNever(state, "statement state");
    }
  };

  const key = wordsKey(words.text);

  return statements.some((one) => wordsKey(one.text) === key && stops(one));
}

/** The ids of the proposals with the words of this statement, about the subject of its Note. */
export async function proposalsWithWords(
  tx: DbTransaction,
  note: Pick<Note, "userId" | "subject" | "thingKeys">,
  text: string,
): Promise<UserFact["id"][]> {
  const proposals = await tx
    .select({
      id: userFacts.id,
      key: userFacts.key,
      value: userFacts.value,
      author: userFacts.author,
    })
    .from(userFacts)
    .where(and(eq(userFacts.userId, note.userId), eq(userFacts.status, "proposed")));

  const key = wordsKey(text);

  return proposals.flatMap((proposal) => {
    const words = claimWords(proposal);

    return "reason" in words || !isNoteAbout(note, words.about) || wordsKey(words.text) !== key
      ? []
      : [proposal.id];
  });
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

type ResolveSource = (item: CitableItem) => CitedSource;

/**
 * The evidence of a claim that its statement cites, or the reason that the claim cannot move. This
 * is the one rule for the two kinds of link that a Note has no citation for (memory.md section 4.1).
 * {@link statementOf} has the rule for a link whose item is gone.
 *
 * - A web page drops out, because the record holds no snapshot of it yet. The confirm of the user
 *   stands behind the statement, so the claim still moves. The row of the claim keeps the page.
 * - A tool approval blocks the claim. It is the authority for a write, not an item in the record,
 *   and it can be the only link that shows the act of the user. So it must not drop out unseen.
 */
function citableItems(claim: UserFact): CitableItem[] | { reason: ClaimBlockReason } {
  const items: CitableItem[] = [];

  for (const link of claim.evidence) {
    if (link.kind === "tool_approval") return { reason: "tool_approval_not_citable" };

    if (link.kind !== "web_page") items.push(link);
  }

  return items;
}

/** The Note citations of one item. An old chat link has no quote, so the message gives it. */
function citationsOf(
  resolve: ResolveSource,
  item: CitableItem,
  parts: readonly string[],
): Citation[] | { reason: ClaimBlockReason } {
  const cited = resolve(item);

  if (!cited.ok) return { reason: cited.reason };

  if (item.kind !== "chat_message") return [item];
  const quotes = parts.map((part) => quoteOf(cited.userWords ?? "", part));

  return quotes.every((quote) => quote !== null)
    ? quotes.map((quote) => ({ ...item, quote }))
    : { reason: "quote_not_in_message" };
}

/**
 * The new statement of a claim that no current Note carries. An item that is gone drops out, as a
 * web page does, when the confirm of the user stands behind the statement (owner, 2027-01-01). Else
 * the user loses the control of a value that readers by key still give.
 */
function statementOf(
  resolve: ResolveSource,
  claim: UserFact,
  words: ClaimWords,
): NoteStatement | { reason: ClaimBlockReason } {
  const items = citableItems(claim);

  if ("reason" in items) return items;
  const citations: Citation[] = [];

  for (const item of items) {
    const found = citationsOf(resolve, item, words.parts);

    if ("reason" in found) {
      if (found.reason === "source_missing" && words.mark === "confirmed") continue;

      return found;
    }

    citations.push(...found);
  }

  const statement = noteStatementSchema.safeParse({
    id: createId("st"),
    text: words.text,
    mark: words.mark,
    state: { status: "active" },
    citations,
    trueFrom: claim.validFrom?.toISOString() ?? null,
    trueUntil: claim.validUntil?.toISOString() ?? null,
    claimId: claim.id,
  });

  return statement.data ?? { reason: "statement_not_valid" };
}

/** One current Note, or the first version of a new one, with the statements of the next version. */
interface Draft {
  about: Person | null;
  current: Note | null;
  header: NoteHeader;
  statements: NoteStatement[];
  pins: readonly NoteStatement["id"][];
  changed: boolean;
}

/** The header of the first version of a Note. */
const newHeader = (about: Person | null): NoteHeader =>
  noteHeaderSchema.parse(
    about
      ? { subject: "thing", title: about.address, thingKind: "person", thingKeys: [about.key] }
      : { subject: "user", title: "The user" },
  );

function nextVersion(
  { current, header, statements, pins }: Draft,
  { userId, writtenAt }: { userId: string; writtenAt: Date },
): Omit<NewNote, "producer"> {
  return {
    ...header,
    noteId: current?.noteId ?? createId("note"),
    userId,
    version: (current?.version ?? 0) + 1,
    statements: noteStatementsSchema.parse(statements),
    pinnedStatementIds: livePins(pins, statements),
    // The start of the transaction can be older than an edit that a lock waited for.
    createdAt: writtenAt,
  };
}

/**
 * Compare the claims of one user with the current Notes. It writes nothing. It holds a lock on the
 * Notes of the user until `tx` ends, so two writers never plan from the same version.
 *
 * Take the locks of your own write on `user_facts` before this call. A push with two fact writes
 * takes the locks of the second one after it. That is safe, because one push at a time runs for a
 * user. A deadlock with a different writer fails the push, and the client sends it again.
 */
export async function planClaimNotes(tx: DbTransaction, userId: string): Promise<ClaimNotesPlan> {
  await lockNotes(tx, userId);

  const writtenAt = await readWriteTime(tx, userId);
  const all = await readClaims(tx, userId);
  const confirmed = all.filter((claim) => claim.status === "confirmed");
  // A claim that starts in the future moves too: `trueFrom` keeps its start.
  const present = confirmed.filter((claim) => !claim.validUntil || claim.validUntil > writtenAt);

  const stored = await tx
    .select()
    .from(notes)
    .where(and(eq(notes.userId, userId), isNull(notes.supersededAt)));

  const drafts: Draft[] = [];
  // These stay as they are. Only the claims about their subjects are blocked, so no second Note of a
  // subject starts.
  const invalid: Note[] = [];

  for (const current of stored) {
    const draft = await unlessInvalid(current, async () => ({
      about: null,
      current,
      header: noteHeaderSchema.parse(current),
      statements: noteStatementsSchema.parse(current.statements),
      pins: await latestPins(tx, current),
      changed: false,
    }));

    if (draft) drafts.push(draft);
    else invalid.push(current);
  }

  const draftOf = (about: Person | null): Draft | undefined =>
    drafts.find((draft) =>
      draft.current ? isNoteAbout(draft.current, about) : draft.about?.address === about?.address,
    );

  /** The active statement that carries the claim, with its Note. */
  const activeOf = (claimId: string): { draft: Draft; statement: NoteStatement } | undefined => {
    for (const draft of drafts) {
      const statement = draft.statements.find(
        (one) => one.claimId === claimId && one.state.status === "active",
      );

      if (statement) return { draft, statement };
    }

    return undefined;
  };

  const ended: NoteStatement["id"][] = [];

  /** Give the statements of a claim a new state. `null` keeps the state that a statement has. */
  const end = (
    claimId: string,
    stateIn: (statement: NoteStatement, draft: Draft) => NoteStatement["state"] | null,
  ): void => {
    for (const draft of drafts) {
      draft.statements = draft.statements.map((statement) => {
        const state = statement.claimId === claimId ? stateIn(statement, draft) : null;

        if (!state) return statement;
        draft.changed = true;
        ended.push(statement.id);

        return { ...statement, state };
      });
    }
  };

  const add = (about: Person | null, statement: NoteStatement): void => {
    let draft = draftOf(about);

    if (!draft) {
      draft = {
        about,
        current: null,
        header: newHeader(about),
        statements: [],
        pins: [],
        changed: true,
      };
      drafts.push(draft);
    }

    draft.statements.push(statement);
    draft.changed = true;
  };

  const accountRelation = await readAccountRelations(tx, userId);

  const read = present.map((claim) => {
    const words = claimWords(claim);

    // An account belongs to the user, so it says nothing about a different person.
    const account = isSettingClaimKey(claim.key)
      ? "owned"
      : "reason" in words || words.about
        ? "none"
        : accountRelation(claim.key, words.parts.join(" "));

    return { claim, words, account };
  });

  // One read for all the claims: most page writes add one, but each blocked claim is checked again.
  const resolve = await resolveCitedSources(tx, {
    userId,
    writtenAt,
    items: read.flatMap(({ claim, words, account }) => {
      if ("reason" in words || account === "owned") return [];
      const active = activeOf(claim.id);

      if (active) return active.statement.mark === "confirmed" ? active.statement.citations : [];
      const items = citableItems(claim);

      return "reason" in items ? [] : items;
    }),
  });

  /**
   * The statement of a claim that stays. When the user confirmed it, a citation whose source is gone
   * drops out, as in {@link statementOf}. The next write of the page or the seed script does it, so
   * until then the statement can cite an item that is gone. The parse keeps the last citation of the
   * user: with none, it refuses the statement, and nothing changes.
   */
  const keep = ({
    draft,
    statement,
  }: {
    draft: Draft;
    statement: NoteStatement;
  }): NoteStatement => {
    if (statement.mark !== "confirmed") return statement;

    const citations = statement.citations.filter((item) => {
      const cited = resolve(item);

      return cited.ok || cited.reason !== "source_missing";
    });

    if (citations.length === statement.citations.length) return statement;
    const next = noteStatementSchema.safeParse({ ...statement, citations }).data;

    if (!next) return statement;
    draft.statements = draft.statements.map((one) => (one.id === next.id ? next : one));
    draft.changed = true;

    return next;
  };

  const dispose = ({ claim, words, account }: (typeof read)[number]): ClaimDisposition => {
    if ("reason" in words) return { kind: "blocked", reason: words.reason };

    if (account === "owned") {
      end(claim.id, (statement) =>
        statement.state.status === "active"
          ? { status: "retired", reason: "source_owned", at: writtenAt.toISOString() }
          : null,
      );

      return { kind: "source_owned" };
    }

    if (invalid.some((note) => isNoteAbout(note, words.about))) {
      return { kind: "blocked", reason: "note_not_valid" };
    }

    const about = words.about?.address ?? null;
    const active = activeOf(claim.id);

    if (active) return { kind: "kept", about, statement: keep(active) };
    const statement = statementOf(resolve, claim, words);

    if ("reason" in statement) return { kind: "blocked", reason: statement.reason };
    add(words.about, statement);

    return { kind: "added", about, statement };
  };

  const claims = read.map((one) => ({
    claim: one.claim,
    disposition: dispose(one),
    sameTextAsAccount: one.account === "same_text",
  }));

  for (const claim of all) {
    if (claim.status !== "confirmed") {
      end(claim.id, (statement, draft) => endOf(claim, statement, { all, draft, writtenAt }));
    }
  }

  return {
    userId,
    writtenAt,
    claims,
    expired: confirmed.length - present.length,
    ended,
    versions: drafts
      .filter(({ changed }) => changed)
      .map((draft) => nextVersion(draft, { userId, writtenAt })),
  };
}

const canonicalKey = (key: string): string => {
  const canon = canonicalizeFactKey(key);

  return canon.ok ? canon.key : key;
};

/**
 * The new state of a statement whose claim ended, or null when its state stays. Only an active
 * statement stops, but a forgotten claim also changes the reason of a statement that ended before.
 * A superseded statement stays, because a different act of the user replaced it.
 */
function endOf(
  claim: UserFact,
  { state }: NoteStatement,
  { all, draft, writtenAt }: { all: readonly UserFact[]; draft: Draft; writtenAt: Date },
): NoteStatement["state"] | null {
  if (claim.status === "rejected") {
    const forgotten = state.status === "retired" && state.reason === FORGOTTEN_REASON;

    // The user said that a rejected statement is not true. That act stays.
    if (forgotten || state.status === "superseded" || state.status === "rejected") return null;

    return {
      status: "retired",
      reason: FORGOTTEN_REASON,
      // `rejectFact` ends the claim at the time of the act.
      at: (claim.validUntil ?? writtenAt).toISOString(),
    };
  }

  if (state.status !== "active") return null;

  const key = canonicalKey(claim.key);

  const carried = (test: (one: UserFact) => boolean): NoteStatement | undefined => {
    const ids = new Set(all.filter(test).map((one) => one.id));

    return draft.statements.findLast((one) => one.claimId !== undefined && ids.has(one.claimId));
  };

  // A claim links to one claim that it replaced, and it can replace more than one. A single-valued
  // key has one confirmed claim, so the key is the second way to the claim that replaces this one.
  const by =
    carried((one) => one.supersedesId === claim.id) ??
    (isSingleValuedKey(key)
      ? carried((one) => one.status === "confirmed" && canonicalKey(one.key) === key)
      : undefined);

  return by
    ? { status: "superseded", by: by.id }
    : { status: "retired", reason: `claim_${claim.status}`, at: writtenAt.toISOString() };
}
