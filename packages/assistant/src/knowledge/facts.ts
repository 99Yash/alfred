import {
  canonicalizeFactKey,
  claimAuthorSchema,
  claimEvidenceListSchema,
  claimProducerSchema,
  claimProvenanceSchema,
  clamp01,
  memoryPageEdit,
  toDisplayText,
  type ClaimAuthor,
  type ClaimEvidence,
  type ClaimProducer,
  type ClaimProvenance,
} from "@alfred/contracts";
import { deployedCommitSha } from "@alfred/env/server";
import { createExecuteRowSchema, db, rowsFromExecute, type DbTransaction } from "@alfred/db";
import {
  rejectedInferences,
  userFactInsertSchema,
  userFacts,
  type NewUserFact,
  type UserFact,
} from "@alfred/db/schemas";
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import { settings } from "@alfred/assistant/settings";
import { publishEvent } from "@alfred/assistant/triggers";
import { emitReplicachePokes } from "@alfred/assistant/triggers";
import {
  classifyDocumentFactKey,
  isSingleValuedKey,
  isUninformativeRelationshipFact,
  validateFactValueForKey,
} from "./fact-policy";
import { noteStopsProposal, planClaimNotes } from "./claim-notes";
import { readClaimSettings } from "./claim-settings";
import { lockNotes, writeNoteVersions } from "./note-versions";
import { valueSignature } from "./signature";
import { logger } from "@alfred/logging";

/**
 * `user_facts.status` values (ADR-0019, ADR-0123). `proposed` is a claim that the user has not
 * confirmed; `retired` is a claim with no evidence that a check can read again.
 */
export const FACT_STATUSES = [
  "proposed",
  "confirmed",
  "rejected",
  "edited",
  "superseded",
  "retired",
] as const;

export const factStatusSchema = z.enum(FACT_STATUSES);

export type FactStatus = (typeof FACT_STATUSES)[number];

/**
 * The producer of a claim that this process writes: the pipeline, the run, the deployed commit
 * (ADR-0128 chain), and the model. A local run has no deployed commit, so it records null.
 */
export function claimProducer(args: {
  pipeline: string;
  runId?: string | null | undefined;
  model?: string | null | undefined;
}): ClaimProducer {
  return {
    pipeline: args.pipeline,
    runId: args.runId ?? null,
    commit: deployedCommitSha(),
    model: args.model ?? null,
  };
}

/**
 * The `user_facts` claim columns of one write. Every writer inserts through it, so the author,
 * the evidence, and the producer are parsed as one record at the write boundary
 * (`claimProvenanceSchema`): a user claim must cite what only the user gives. The DB CHECKs are
 * the second line. The writer itself resolves the cited source and its authority.
 */
export function claimColumns(
  provenance: ClaimProvenance,
): Pick<NewUserFact, "author" | "evidence" | "producer"> {
  const parsed = claimProvenanceSchema.parse(provenance);

  return { author: parsed.author, evidence: parsed.evidence, producer: parsed.producer };
}

// --- schemas ---

const proposeFactFieldsSchema = userFactInsertSchema
  .pick({
    userId: true,
    key: true,
    value: true,
    confidence: true,
    validFrom: true,
    validUntil: true,
  })
  .extend({
    userId: z.string().min(1),
    key: z.string().min(1).max(200),
    // `proposeFact` runs the per-key policy check.
    value: z.unknown(),
    /** Clamped to [0, 1]: model confidences have no enforced range. It is not evidence. */
    confidence: z.number().transform(clamp01),
  }) satisfies z.ZodType<
  Pick<NewUserFact, "userId" | "key" | "value" | "confidence" | "validFrom" | "validUntil">
>;

/**
 * A claim write. `ClaimProvenance` is a union on the author: a user claim must cite evidence that
 * only the user gives, so a mail or a page can never write one (#1889).
 */
export type ProposeFactArgs = z.input<typeof proposeFactFieldsSchema> & ClaimProvenance;

const rejectClaimArgsSchema = z.object({
  factId: z.string().min(1),
  userId: z.string().min(1),
  reason: z.unknown().optional(),
});

type RejectClaimArgs = z.infer<typeof rejectClaimArgsSchema>;

const rejectFactArgsSchema = rejectClaimArgsSchema.extend({
  /** The `rowVersion` that the user saw. A tab from before this field sends none. */
  seenRowVersion: z.number().int().min(0).optional(),
});

export type RejectFactArgs = z.infer<typeof rejectFactArgsSchema>;

// --- row shape ---

/** `UserFact` with the zod-parsed `status`, `author`, `evidence`, and `producer` narrowed. */
export type FactRow = Omit<UserFact, "status" | "author" | "evidence" | "producer"> & {
  status: FactStatus;
  author: ClaimAuthor;
  evidence: ClaimEvidence[];
  producer: ClaimProducer;
};

/** INSERT…RETURNING gives `T | undefined`. */
function requireRow<T>(row: T | undefined, op: string): T {
  if (row == null) throw new Error(`[memory.facts] ${op} returned no row`);

  return row;
}

/** A raw row: the chain query reads the claim columns as plain JSON and text. */
type RawFactRow = Omit<UserFact, "author" | "evidence" | "producer"> & {
  author: string;
  evidence: unknown;
  producer: unknown;
};

function rowToFact(r: RawFactRow): FactRow {
  return {
    ...r,
    status: factStatusSchema.parse(r.status),
    author: claimAuthorSchema.parse(r.author),
    evidence: claimEvidenceListSchema.parse(r.evidence),
    producer: claimProducerSchema.parse(r.producer),
  };
}

/** The status of a new claim: the user's own claim is confirmed; an agent claim waits for the user. */
function statusAtWrite(author: ClaimAuthor): FactStatus {
  return author === "user" ? "confirmed" : "proposed";
}

// --- shared write steps ---

/**
 * A caller that already holds a transaction passes it as `exec` (a Replicache push passes its
 * savepoint `tx`). The write then commits or rolls back with it, and the caller pokes. A caller
 * with no transaction passes `"own"`: the write opens its own transaction and pokes after it.
 */
type FactExec = { exec: DbTransaction | "own" };

/**
 * Wait for {@link holdFactWrites} before this transaction holds a different lock. A write of a claim
 * takes this same table lock, but later, when it can already hold a lock that the other side needs.
 */
export async function joinFactWrites(tx: DbTransaction): Promise<void> {
  await tx.execute(sql`lock table ${userFacts} in row exclusive mode`);
}

/** Serialize writes per `(userId, canonical key)`, or two writers can both add a confirmed single-valued row. */
async function lockFactKey(tx: DbTransaction, userId: string, key: string): Promise<void> {
  await joinFactWrites(tx);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${userId}:${key}`}, 0))`);
}

/**
 * Stop each fact write until `tx` ends, and wait for the writes that run now. A reader that moves
 * the claims to a different store reads after this call, so it sees each earlier write.
 *
 * It is one table lock, not a lock on each row. An edit updates several rows in its own order, so
 * row locks can deadlock with it. An edit also inserts the new claim in a new row, and a row lock on
 * the old one does not show it. Take this lock before any row lock on `user_facts`.
 */
export async function holdFactWrites(tx: DbTransaction): Promise<void> {
  await tx.execute(sql`lock table ${userFacts} in share mode`);
}

/** The canonical key. An unknown key stays as is. */
function canonicalKeyOf(rawKey: string) {
  const canon = canonicalizeFactKey(rawKey);

  return canon.ok ? { known: true, key: canon.key } : { known: false, key: rawKey };
}

/** `proposed` and `confirmed` rows for `(userId, key)`, `confirmed` first, then newest first. No `validFrom` upper bound: under the fact-key lock the reader's `now()` is its transaction start, so a bound would hide a row committed by the previous lock holder. `confirmed` sorts first so the 50-row cap cannot drop the confirmed row of a single-valued key behind newer proposals. */
async function activeFactsForKey(
  tx: DbTransaction,
  userId: string,
  key: string,
): Promise<UserFact[]> {
  return tx
    .select()
    .from(userFacts)
    .where(
      and(
        eq(userFacts.userId, userId),
        eq(userFacts.key, key),
        inArray(userFacts.status, ["proposed", "confirmed"]),
        or(isNull(userFacts.validUntil), gt(userFacts.validUntil, sql`now()`)),
      ),
    )
    .orderBy(asc(userFacts.status), desc(userFacts.createdAt))
    .limit(50);
}

/** The confirmed rows of a single-valued key that hold a value other than `sig`. */
function confirmedConflicts(
  active: readonly UserFact[],
  key: string,
  sig: string,
  excludeId?: string,
): UserFact[] {
  if (!isSingleValuedKey(key)) return [];

  return active.filter(
    (row) =>
      row.id !== excludeId && row.status === "confirmed" && valueSignature(row.value) !== sig,
  );
}

/**
 * The active rows of `(userId, key)` that already hold the value `sig`, for a new claim by `author`.
 * `skip`: the write adds nothing. An agent claim skips any holder. A user claim skips only a
 * confirmed holder: a matching proposal must not swallow the user's own assertion, so the user
 * claim supersedes it (ADR-0123: the user's word wins at once).
 */
function sameValueHolders(
  active: readonly UserFact[],
  sig: string,
  author: ClaimAuthor,
): { kind: "skip" } | { kind: "write"; supersede: UserFact[] } {
  const holders = active.filter((row) => valueSignature(row.value) === sig);

  if (author === "agent")
    return holders.length > 0 ? { kind: "skip" } : { kind: "write", supersede: [] };

  if (holders.some((row) => row.status === "confirmed")) return { kind: "skip" };

  return { kind: "write", supersede: holders };
}

async function supersedeFacts(
  tx: DbTransaction,
  userId: string,
  ids: readonly string[],
  at: Date,
): Promise<void> {
  if (ids.length === 0) return;

  await tx
    .update(userFacts)
    .set({
      status: "superseded",
      validUntil: at,
      rowVersion: sql`${userFacts.rowVersion} + 1`,
    })
    .where(and(eq(userFacts.userId, userId), inArray(userFacts.id, [...ids])));
}

/**
 * Run `body` on `exec` when the caller holds a transaction. For `"own"`, open one, and poke
 * Replicache after it commits, so the client pull sees the row. `null` means no write to show.
 */
async function inFactTransaction<T>(
  exec: DbTransaction | "own",
  userId: string,
  body: (tx: DbTransaction) => Promise<T | null>,
): Promise<T | null> {
  if (exec !== "own") return body(exec);

  const result = await db().transaction(body);

  if (result !== null) emitReplicachePokes([userId]);

  return result;
}

/**
 * {@link inFactTransaction} for a write of the memory page. The Notes follow the claims in the same
 * transaction, so a run that starts after the commit reads the correction (memory.md section 5). A
 * claim that cannot move stays out of the Notes, and it never fails the write of the user. `body`
 * returns `null` only when it changed no claim.
 */
async function inPageTransaction(
  exec: DbTransaction | "own",
  userId: string,
  body: (tx: DbTransaction) => Promise<FactRow | null>,
): Promise<FactRow | null> {
  return inFactTransaction(exec, userId, async (tx) => {
    const row = await body(tx);

    if (!row) return null;
    const plan = await planClaimNotes(tx, userId);
    await writeNoteVersions(tx, plan, claimProducer({ pipeline: "memory-page" }));

    const blocked = plan.claims.flatMap(({ claim, disposition }) =>
      disposition.kind === "blocked" ? [{ claimId: claim.id, reason: disposition.reason }] : [],
    );

    if (blocked.length > 0) {
      logger.warn({ userId, blocked }, "[memory.facts] a claim did not move to a Note");
    }

    return row;
  });
}

// --- propose ---

/**
 * Insert a claim (ADR-0123). A user claim is confirmed; an agent claim is `proposed` until the
 * user confirms it (memory.md §9 Q6). The model's confidence confirms nothing.
 * The unbypassable backstop of the capture gate (#330, ADR-0079), in order:
 *  0. Canonicalize the key. An unknown key is rejected from a document; other
 *     evidence keeps it with a drift trace.
 *  0a. Drop relationship junk from any source (#492).
 *  1. Documents: reject `not_writable` keys and bad values. Authorship is the
 *     workflow gate's job.
 *  2. Skip a value the user already rejected, and an agent claim whose words a Note holds or the
 *     user ended there (`noteStopsProposal`).
 *  3. Skip an active duplicate.
 *  4. Single-valued conflict: a user claim supersedes the confirmed value; an agent claim is
 *     held as `proposed` beside it. Code cannot tell "the user moved" from a leaked contact
 *     value, so surface it instead of overwriting.
 */
export async function proposeFact(args: ProposeFactArgs): Promise<FactRow | null> {
  const parsed = proposeFactFieldsSchema.parse(args);
  const { author, evidence, producer } = args;
  const fromDocument = author === "agent" && evidence.some((link) => link.kind === "document");

  // (0) Canonicalize before any dedup or conflict check.
  const { known, key } = canonicalKeyOf(parsed.key);

  if (!known) {
    // Unknown key: reject from documents; keep from other evidence with a drift trace.
    if (fromDocument) return null;
    logger.warn(
      `[memory.facts] fact_key_unknown_non_document: persisting unknown key as-is ` +
        `(pipeline=${producer.pipeline}, key=${JSON.stringify(parsed.key)})`,
    );
  }

  // (0a) Relationship junk, from any source.
  if (known && isUninformativeRelationshipFact(key, parsed.value)) return null;

  // (1) Document write policy.
  if (fromDocument && known) {
    if (classifyDocumentFactKey(key) === "not_writable") return null;

    if (!validateFactValueForKey(key, parsed.value).ok) return null;
  }

  const sig = valueSignature(parsed.value);
  const userDriven = author === "user";
  const status = statusAtWrite(author);

  return inFactTransaction("own", parsed.userId, async (tx) => {
    await lockFactKey(tx, parsed.userId, key);

    // The locks go in the order of a page write: the claims, and then the Notes. A page write holds the
    // Notes until it commits, so each check below sees all of an act or nothing of it. Extraction
    // writes few claims for each item, so the lock and the one read of a Note cost little.
    if (!userDriven) {
      await lockNotes(tx, parsed.userId);

      if (await noteStopsProposal(tx, parsed.userId, { key, value: parsed.value, author })) {
        return null;
      }
    }

    // (2) Already rejected.
    const [rejectedHit] = await tx
      .select({ id: rejectedInferences.id })
      .from(rejectedInferences)
      .where(
        and(
          eq(rejectedInferences.userId, parsed.userId),
          eq(rejectedInferences.key, key),
          eq(rejectedInferences.valueSignature, sig),
        ),
      )
      .limit(1);

    // A rejection stops the agent from proposing the value again. The user's own word still wins.
    if (rejectedHit && !userDriven) return null;

    // (3) Active duplicate. A user claim supersedes a matching proposal (`sameValueHolders`).
    const active = await activeFactsForKey(tx, parsed.userId, key);
    const same = sameValueHolders(active, sig, author);

    if (same.kind === "skip") return null;

    // (4) Single-valued conflict with a confirmed value: only a user claim retires it.
    const conflictRows = userDriven ? confirmedConflicts(active, key, sig) : [];

    await supersedeFacts(
      tx,
      parsed.userId,
      [...same.supersede, ...conflictRows].map((r) => r.id),
      parsed.validFrom ?? new Date(),
    );

    const [row] = await tx
      .insert(userFacts)
      .values({
        userId: parsed.userId,
        key,
        value: parsed.value,
        confidence: parsed.confidence,
        status,
        ...claimColumns(args),
        validFrom: parsed.validFrom ?? null,
        validUntil: parsed.validUntil ?? null,
        supersedesId: same.supersede[0]?.id ?? conflictRows[0]?.id ?? null,
      })
      .returning();

    const inserted = rowToFact(requireRow(row, "proposeFact"));

    // Same tx as the fact, so a rollback leaves no phantom toast. An unconfirmed claim emits nothing.
    if (status === "confirmed") {
      await publishEvent({
        tx,
        userId: parsed.userId,
        kind: "memory.fact_learned",
        payload: {
          factId: inserted.id,
          key: inserted.key,
          preview: previewValue(inserted.value),
          confidence: inserted.confidence,
        },
      });
    }

    return inserted;
  });
}

/** One-line preview for toasts, at most 280 chars. */
function previewValue(value: unknown): string {
  const s = toDisplayText(value);

  return s.length > 280 ? s.slice(0, 277) + "…" : s;
}

// --- confirm ---

/**
 * The user confirms a `proposed` claim: it becomes `confirmed`, keeps its author, and cites the
 * user's confirm. The confirm binds to the row that the user saw: `seenRowVersion` must equal the
 * row's `rowVersion`, or nothing changes (the next pull shows the current row). A repeat is a
 * no-op. An alias key moves to its canonical form, and the prior confirmed value of a
 * single-valued key is superseded. A claim with its home in Settings also writes the setting. When
 * the setting cannot take the value, nothing changes and the proposal stays, so the claim and the
 * setting never disagree (memory.md section 3.3 rule 10).
 */
export async function confirmFact({
  factId,
  userId,
  seenRowVersion,
  exec,
}: { factId: string; userId: string; seenRowVersion: number } & FactExec): Promise<FactRow | null> {
  return inPageTransaction(exec, userId, async (tx) => {
    const readProposed = async (): Promise<UserFact | undefined> => {
      const [row] = await tx
        .select()
        .from(userFacts)
        .where(
          and(
            eq(userFacts.id, factId),
            eq(userFacts.userId, userId),
            eq(userFacts.status, "proposed"),
            eq(userFacts.rowVersion, seenRowVersion),
          ),
        )
        .limit(1);

      return row;
    };

    const candidate = await readProposed();

    if (!candidate) return null;

    const { key } = canonicalKeyOf(candidate.key);
    await lockFactKey(tx, userId, key);

    // Read again under the lock: a committed concurrent confirm or reject may have moved the row.
    const old = await readProposed();

    if (!old) return null;
    const setting = (await readClaimSettings(tx, userId, [old])).get(old.id);

    if (setting && !setting.ok) {
      logger.warn(
        { userId, claimId: old.id, key, problem: setting.problem },
        "[memory.facts] a setting cannot take the value, so the confirm is refused",
      );

      return null;
    }

    const conflicts = confirmedConflicts(
      await activeFactsForKey(tx, userId, key),
      key,
      valueSignature(old.value),
      old.id,
    );

    const now = new Date();

    await supersedeFacts(
      tx,
      userId,
      conflicts.map((r) => r.id),
      now,
    );

    const [row] = await tx
      .update(userFacts)
      .set({
        key,
        evidence: [
          ...claimEvidenceListSchema.parse(old.evidence),
          memoryPageEdit("confirm", now.toISOString()),
        ],
        status: "confirmed",
        supersedesId: conflicts[0]?.id ?? old.supersedesId,
        rowVersion: sql`${userFacts.rowVersion} + 1`,
      })
      .where(
        and(
          eq(userFacts.id, old.id),
          eq(userFacts.userId, userId),
          eq(userFacts.status, "proposed"),
          eq(userFacts.rowVersion, seenRowVersion),
        ),
      )
      // The older claims changed already, so a row that moved must throw and roll them back.
      .returning();

    const confirmed = rowToFact(requireRow(row, "confirmFact"));

    if (setting) await settings({ userId, exec: tx }).set(setting.key, setting.value);

    return confirmed;
  });
}

// --- reject ---

/** Record the value of a claim that the user ended, so extraction does not propose it again. */
async function recordRejected(
  tx: DbTransaction,
  claim: Pick<UserFact, "id" | "userId" | "key" | "value">,
  reason?: RejectClaimArgs["reason"],
): Promise<void> {
  await tx
    .insert(rejectedInferences)
    .values({
      userId: claim.userId,
      key: claim.key,
      valueSignature: valueSignature(claim.value),
      proposedFactId: claim.id,
      reason: reason ?? null,
    })
    .onConflictDoNothing();
}

/**
 * The claim part of a reject: no reader gives the claim, and extraction does not propose it again.
 * An act on a statement ends its claim with this. `only` limits the rows that it can end.
 */
export async function rejectClaim(
  tx: DbTransaction,
  { factId, userId, reason }: RejectClaimArgs,
  only?: SQL,
): Promise<FactRow | null> {
  const [row] = await tx
    .update(userFacts)
    .set({
      status: "rejected",
      validUntil: new Date(),
      rowVersion: sql`${userFacts.rowVersion} + 1`,
    })
    .where(and(eq(userFacts.id, factId), eq(userFacts.userId, userId), only))
    .returning();

  if (!row) return null;

  await recordRejected(tx, row, reason);

  return rowToFact(row);
}

/**
 * The user edited the statement of this claim. The new words are in the Note and have no key, so a
 * reader by key finds nothing, and never the old value. Extraction does not propose that value again.
 */
export async function closeEditedClaim(
  tx: DbTransaction,
  { factId, userId }: { factId: string; userId: string },
): Promise<void> {
  const [row] = await tx
    .update(userFacts)
    .set({
      status: "edited",
      validUntil: new Date(),
      rowVersion: sql`${userFacts.rowVersion} + 1`,
    })
    .where(
      and(
        eq(userFacts.id, factId),
        eq(userFacts.userId, userId),
        eq(userFacts.status, "confirmed"),
      ),
    )
    .returning();

  if (row) await recordRejected(tx, row);
}

/**
 * The user rejects a `proposed` claim: mark it `rejected` and record the signature, so extraction
 * does not propose it again. It acts only on the row that the user saw, as {@link confirmFact} does,
 * so a late reject never ends a claim that the user confirmed. A repeat is a no-op.
 *
 * It is one guarded update and takes no key lock, because it changes one row. When a confirm holds
 * that row, the update waits, and Postgres then checks the guard on the row that the confirm wrote.
 */
export async function rejectFact({
  exec,
  ...args
}: RejectFactArgs & FactExec): Promise<FactRow | null> {
  const { seenRowVersion, ...claim } = rejectFactArgsSchema.parse(args);

  const asSeen = and(
    eq(userFacts.status, "proposed"),
    seenRowVersion === undefined ? undefined : eq(userFacts.rowVersion, seenRowVersion),
  );

  return inPageTransaction(exec, claim.userId, (tx) => rejectClaim(tx, claim, asSeen));
}

// --- recall ---

export interface RecallOpts {
  /** Include `proposed` rows. Default false. */
  includeProposed?: boolean;
  /** Default 50. */
  limit?: number;
}

/**
 * Active rows for `(userId, key)` inside their validity window, newest first.
 * A key can hold several values, so there can be several rows.
 */
export async function recallActiveByKey(
  userId: string,
  key: string,
  opts: RecallOpts = {},
): Promise<FactRow[]> {
  const limit = opts.limit ?? 50;

  const statuses = opts.includeProposed
    ? or(eq(userFacts.status, "confirmed"), eq(userFacts.status, "proposed"))
    : eq(userFacts.status, "confirmed");

  const rows = await db()
    .select()
    .from(userFacts)
    .where(
      and(
        eq(userFacts.userId, userId),
        eq(userFacts.key, key),
        statuses,
        or(isNull(userFacts.validFrom), lte(userFacts.validFrom, sql`now()`)),
        or(isNull(userFacts.validUntil), gt(userFacts.validUntil, sql`now()`)),
      ),
    )
    .orderBy(desc(userFacts.createdAt))
    .limit(limit);

  return rows.map(rowToFact);
}

/** Latest active row for `(userId, key)`, or null. */
export async function recallLatestByKey(
  userId: string,
  key: string,
  opts: Omit<RecallOpts, "limit"> = {},
): Promise<FactRow | null> {
  const [row] = await recallActiveByKey(userId, key, { ...opts, limit: 1 });

  return row ?? null;
}

/** Facts by status, newest first, for the memory page. */
export async function listFactsByStatus(
  userId: string,
  status: FactStatus,
  limit = 100,
): Promise<FactRow[]> {
  const rows = await db()
    .select()
    .from(userFacts)
    .where(and(eq(userFacts.userId, userId), eq(userFacts.status, status)))
    .orderBy(desc(userFacts.updatedAt), asc(userFacts.id))
    .limit(limit);

  return rows.map(rowToFact);
}

/** Stops a corrupt or cyclic `supersedes_id` chain from running away. */
const MAX_SUPERSESSION_DEPTH = 256;

/** A `user_facts` row from the chain query. Its timestamps arrive as text and parse to `Date`. */
const supersessionChainRowSchema = createExecuteRowSchema(userFacts);

/**
 * The supersession chain, tip first, in one `WITH RECURSIVE` query scoped to
 * `userId`. Columns come from table metadata, so the parsed rows feed `rowToFact`.
 */
export async function getSupersessionChain(userId: string, factId: string): Promise<FactRow[]> {
  const columns = getTableColumns(userFacts);

  const projection = sql.join(
    Object.entries(columns).map(([jsName, column]) => sql`${column} as ${sql.identifier(jsName)}`),
    sql`, `,
  );

  const result = await db().execute(sql`
    with recursive chain as (
      select ${projection}, 0 as depth
        from ${userFacts}
       where ${userFacts.id} = ${factId} and ${userFacts.userId} = ${userId}
      union all
      select ${projection}, c.depth + 1
        from ${userFacts}
        join chain c on ${userFacts.id} = c.${sql.identifier("supersedesId")}
       where ${userFacts.userId} = ${userId} and c.depth < ${MAX_SUPERSESSION_DEPTH}
    )
    select * from chain order by depth
  `);

  return rowsFromExecute(result, supersessionChainRowSchema).map(rowToFact);
}
