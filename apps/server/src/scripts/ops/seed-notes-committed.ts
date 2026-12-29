/**
 * Write the first Notes from the claims that the user said or confirmed (ADR-0137 decision 9,
 * docs/theory/memory.md section 9). The unreviewed proposals do not move. `user_facts` does not
 * change, because its readers stay until the last step.
 *
 * Each claim gets one disposition: a statement, `source_owned` (a connected account holds the
 * value), or the reason that blocks it. One blocked claim stops the user, so no import is partial.
 * The work for one user is one transaction, and fact writes wait for it.
 *
 * A second run writes nothing. It compares the claims with the seeded statements and reports the
 * drift. A blocked claim, drift, or an error gives exit code 1.
 *
 * The output has ids, counts, and codes only. `--preview` also prints the private text, so use it
 * only on a local terminal. Bundled for prod. Dry by default; `--commit` writes.
 *
 *   node dist/scripts/ops/seed-notes-committed.js
 *   node dist/scripts/ops/seed-notes-committed.js --preview
 *   node dist/scripts/ops/seed-notes-committed.js --commit
 */
import {
  claimProducer,
  holdFactWrites,
  readSourceOwnedSignatures,
  resolveCitedSource,
  valueSignature,
  type CitedSourceProblem,
} from "@alfred/assistant/knowledge";
import {
  assertNever,
  RELATIONSHIP_FACT_PREFIX,
  splitEmail,
  toDisplayText,
  type ClaimEvidence,
} from "@alfred/contracts";
import {
  noteHeaderSchema,
  noteStatementsSchema,
  type NoteStatement,
} from "@alfred/contracts/notes";
import { registrableDomain, thingKey, type ThingKey } from "@alfred/contracts/thing-key";
import { db, warmPool, type DbTransaction } from "@alfred/db";
import { sha256Canonical } from "@alfred/db/hash";
import { createId, runAtomic } from "@alfred/db/helpers";
import { pgErrorChain } from "@alfred/db/pg-errors";
import { notes, user, userFacts, type NewNote } from "@alfred/db/schemas";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { closeScriptResources } from "../script-runtime";

const COMMIT = process.argv.includes("--commit");

const PREVIEW = process.argv.includes("--preview");

const PIPELINE = "seed-notes";

type Claim = typeof userFacts.$inferSelect;

type Citation = NoteStatement["citations"][number];

type BlockReason =
  | CitedSourceProblem
  | "value_not_text"
  | "relationship_value_not_known"
  | "address_not_valid"
  | "quote_not_in_message"
  | "web_page_not_citable"
  | "tool_approval_not_citable"
  | "statement_not_valid";

type Blocked = { kind: "blocked"; reason: BlockReason };

/** The person that a `relationship:<email>` claim is about. */
type Person = { address: string; key: ThingKey };

type Disposition =
  | Blocked
  | { kind: "source_owned" }
  /** `about` is null when the claim is about the user. */
  | { kind: "statement"; about: Person | null; statement: NoteStatement };

type Disposed<D extends Disposition = Disposition> = { claim: Claim; disposition: D };

type Carried = Disposed<Extract<Disposition, { kind: "statement" }>>;

const blocked = (reason: BlockReason): Blocked => ({ kind: "blocked", reason });

const textSchema = z.string().trim().min(1);

const relationshipSchema = z.union([
  textSchema.transform((role) => ({ role, since: undefined })),
  z.strictObject({ role: textSchema, since: textSchema.optional() }),
]);

/**
 * The one selection rule, for the dry run, the write, and the comparison. Each claim that the user
 * said or confirmed moves (memory.md section 9), also one that starts in the future: `trueFrom`
 * keeps its start. An expired claim does not move. `confirmed` covers both authors, because a claim
 * that the user said is confirmed at write.
 */
async function selectClaims(tx: DbTransaction, userId: string, now: Date) {
  const rows = await tx
    .select({
      claim: userFacts,
      // Drizzle parses a JSON string a second time, so it reads the text "1990" as a number.
      text: sql<
        string | null
      >`case jsonb_typeof(${userFacts.value}) when 'string' then ${userFacts.value} #>> '{}' end`,
    })
    .from(userFacts)
    .where(and(eq(userFacts.userId, userId), eq(userFacts.status, "confirmed")))
    .orderBy(asc(userFacts.createdAt), asc(userFacts.id));

  const confirmed = rows.map(({ claim, text }) => ({ ...claim, value: text ?? claim.value }));
  const claims = confirmed.filter((claim) => !claim.validUntil || claim.validUntil > now);

  return { claims, expired: confirmed.length - claims.length };
}

/** The value in words, and the parts of it that a quote must hold. It adds nothing to the value. */
function claimWords(claim: Claim): { text: string; parts: string[] } | Blocked {
  if (claim.key.startsWith(RELATIONSHIP_FACT_PREFIX)) {
    const value = relationshipSchema.safeParse(claim.value);

    if (!value.success) return blocked("relationship_value_not_known");
    const { role, since } = value.data;

    return {
      text: `Relationship to the user: ${role}${since ? `, since ${since}` : ""}.`,
      parts: since ? [role, since] : [role],
    };
  }

  const value = textSchema.safeParse(claim.value);

  if (!value.success) return blocked("value_not_text");
  const label = claim.key.replace(/[_:]+/g, " ");

  return {
    text: `${label.charAt(0).toUpperCase()}${label.slice(1)}: ${value.data}.`,
    parts: [value.data],
  };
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
): Promise<Citation[] | Blocked> {
  if (link.kind === "web_page") return blocked("web_page_not_citable");

  if (link.kind === "tool_approval") return blocked("tool_approval_not_citable");

  const cited = await resolveCitedSource(tx, { ...source, item: link });

  if (!cited.ok) return blocked(cited.reason);

  if (link.kind !== "chat_message") return [link];
  const quotes = parts.map((part) => quoteOf(cited.userWords ?? "", part));

  return quotes.every((quote) => quote !== null)
    ? quotes.map((quote) => ({ ...link, quote }))
    : blocked("quote_not_in_message");
}

async function disposeClaim(
  tx: DbTransaction,
  claim: Claim,
  { writtenAt, sourceOwned }: { writtenAt: Date; sourceOwned: ReadonlySet<string> },
): Promise<Disposition> {
  const isRelationship = claim.key.startsWith(RELATIONSHIP_FACT_PREFIX);
  const about = isRelationship ? personOf(claim.key) : null;

  if (isRelationship && !about) return blocked("address_not_valid");
  const words = claimWords(claim);

  if ("kind" in words) return words;

  // An account belongs to the user, so it says nothing about a different person.
  if (!about && words.parts.some((part) => sourceOwned.has(valueSignature(part)))) {
    return { kind: "source_owned" };
  }

  const citations: Citation[] = [];

  for (const link of claim.evidence) {
    const found = await citationsOf(tx, { userId: claim.userId, writtenAt }, link, words.parts);

    if ("kind" in found) return found;
    citations.push(...found);
  }

  const parsed = noteStatementsSchema.safeParse([
    {
      id: createId("st"),
      text: words.text,
      mark: claim.author === "user" ? "user_said" : "confirmed",
      state: { status: "active" },
      citations,
      trueFrom: claim.validFrom?.toISOString() ?? null,
      trueUntil: claim.validUntil?.toISOString() ?? null,
    },
  ]);

  const statement = parsed.data?.[0];

  return statement ? { kind: "statement", about, statement } : blocked("statement_not_valid");
}

/** One Note about the user, and one about each person. */
function firstNotes(userId: string, writtenAt: Date, carried: readonly Carried[]): NewNote[] {
  const subjects = Map.groupBy(carried, ({ disposition }) => disposition.about?.address ?? null);

  return [...subjects.values()].flatMap((group) => {
    const about = group[0]?.disposition.about;

    const header = noteHeaderSchema.parse(
      about
        ? { subject: "thing", title: about.address, thingKind: "person", thingKeys: [about.key] }
        : { subject: "user", title: "The user" },
    );

    return {
      ...header,
      noteId: createId("note"),
      userId,
      version: 1,
      statements: noteStatementsSchema.parse(group.map((one) => one.disposition.statement)),
      producer: claimProducer({ pipeline: PIPELINE }),
      // The start of the transaction can be older than an edit that the lock waited for.
      createdAt: writtenAt,
    };
  });
}

/** Each statement of the Notes by its id, with a hash of all that it says except the id. */
function statementContents(
  rows: readonly Pick<NewNote, "subject" | "title" | "statements">[],
): Map<string, string> {
  return new Map(
    rows.flatMap(({ subject, title, statements }) =>
      statements.map(({ id, ...content }) => [id, sha256Canonical({ subject, title, content })]),
    ),
  );
}

function printClaim({ claim, disposition }: Disposed, target?: string): void {
  switch (disposition.kind) {
    case "statement": {
      const { mark, citations, text } = disposition.statement;
      const cites = citations.map((citation) => citation.kind).join(",");
      console.log(`  ${claim.id} -> ${target} [${mark}] cites=${cites}`);

      if (PREVIEW) console.log(`      ${disposition.about?.address ?? "The user"} | ${text}`);
      break;
    }

    case "blocked":
      console.log(`  ${claim.id} -> blocked: ${disposition.reason}`);

      if (PREVIEW) console.log(`      ${claim.key} | ${toDisplayText(claim.value)}`);
      break;
    case "source_owned":
      console.log(`  ${claim.id} -> source_owned`);

      if (PREVIEW) console.log(`      ${claim.key} | ${toDisplayText(claim.value)}`);
      break;
    default:
      assertNever(disposition, "disposition");
  }
}

/** Compare the present claims with the seeded statements. The result is true when they agree. */
function compareWithSeed(
  disposed: readonly Disposed[],
  present: ReadonlyMap<string, string>,
  seeded: ReadonlyMap<string, string>,
): boolean {
  const left = new Map(seeded);
  let missing = 0;

  for (const one of disposed) {
    const { disposition } = one;
    const id = disposition.kind === "statement" ? disposition.statement.id : null;
    const match = id && [...left].find(([, content]) => content === present.get(id))?.[0];

    if (match) left.delete(match);
    else if (disposition.kind !== "source_owned") missing += 1;

    printClaim(one, match || "not in the Notes");
  }

  for (const id of left.keys()) console.log(`  ${id} -> no present claim`);

  const agrees = missing === 0 && left.size === 0;

  console.log(
    agrees
      ? "  the seeded Notes agree with the claims; nothing to do"
      : `  ! drift: claims not in the Notes=${missing}, statements with no claim=${left.size}`,
  );

  return agrees;
}

/** The result is false when the owner must act. */
async function seedUser(tx: DbTransaction, userId: string): Promise<boolean> {
  // One seed at a time for each user, so the second one sees the Notes of the first one.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`${PIPELINE}:${userId}`}, 0))`,
  );

  const existing = await tx.select().from(notes).where(eq(notes.userId, userId));
  const seeded = existing.filter((note) => note.producer.pipeline === PIPELINE);

  if (existing.length > 0 && seeded.length === 0) {
    console.log("  a different writer made the Notes; nothing to do");

    return true;
  }

  // From here a rejection or an edit waits for the end of this transaction.
  await holdFactWrites(tx);
  const writtenAt = new Date();
  const { claims, expired } = await selectClaims(tx, userId, writtenAt);
  const sourceOwned = await readSourceOwnedSignatures(tx, userId);
  const disposed: Disposed[] = [];

  for (const claim of claims) {
    disposed.push({
      claim,
      disposition: await disposeClaim(tx, claim, { writtenAt, sourceOwned }),
    });
  }

  const carried = disposed.flatMap(({ claim, disposition }): Carried[] =>
    disposition.kind === "statement" ? [{ claim, disposition }] : [],
  );

  const blockedCount = disposed.filter((one) => one.disposition.kind === "blocked").length;
  const rows = firstNotes(userId, writtenAt, carried);

  console.log(
    `  claims=${claims.length} statements=${carried.length} blocked=${blockedCount} ` +
      `source_owned=${claims.length - carried.length - blockedCount} expired=${expired}`,
  );

  if (seeded.length > 0) {
    return compareWithSeed(disposed, statementContents(rows), statementContents(seeded));
  }

  for (const one of disposed) {
    printClaim(one, one.disposition.kind === "statement" ? one.disposition.statement.id : "");
  }

  if (blockedCount > 0) {
    console.log("  ! no Note written: settle each blocked claim first");

    return false;
  }

  if (COMMIT && rows.length > 0) await tx.insert(notes).values(rows);
  console.log(`  ${COMMIT ? "wrote" : "[dry] would write"} ${rows.length} Notes`);

  return true;
}

/** The name and the code of an error. A message can hold the bound parameters, or a value. */
function errorCode(e: unknown): string {
  const name = e instanceof Error ? e.name : "unknown error";
  const code = [...pgErrorChain(e)].find((link) => link.code)?.code;

  return code ? `${name} ${code}` : name;
}

async function main() {
  await warmPool();

  console.log(
    `# First Notes: mode=${COMMIT ? "COMMIT" : "DRY (a commit makes new statement ids)"}`,
  );

  // Each user, not only a user with a claim: the last claim of a seeded user can go.
  for (const { id } of await db().select({ id: user.id }).from(user).orderBy(asc(user.id))) {
    console.log(`\n=== user=${id} ===`);

    try {
      if (!(await runAtomic(db(), (tx) => seedUser(tx, id)))) process.exitCode = 1;
    } catch (e) {
      console.error(`  ! rolled back: ${errorCode(e)}`);
      process.exitCode = 1;
    }
  }

  console.log("\n# done");
}

try {
  await main();
} catch (e) {
  console.error(errorCode(e));
  process.exitCode = 1;
} finally {
  await closeScriptResources();
}
