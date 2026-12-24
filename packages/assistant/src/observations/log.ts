import { db } from "@alfred/db";
import { observationFamilyHeads, observations, type Observation } from "@alfred/db/schemas";
import {
  observationInsertSchema,
  type ObservationInsert,
  type ObservationInsertInput,
} from "@alfred/contracts";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { sha256Canonical } from "@alfred/db/hash";
import { PG_UNIQUE_VIOLATION, pgErrorChain } from "@alfred/db/pg-errors";
import type { DbTransaction } from "@alfred/db";

/**
 * Join to the live head of each observation family. Use as
 * `.innerJoin(observationFamilyHeads, liveObservationHeadJoin())`. Returns `SQL`,
 * never `undefined`, so a silent cross join cannot compile.
 */
export function liveObservationHeadJoin(): SQL {
  const predicate = and(
    eq(observationFamilyHeads.userId, observations.userId),
    eq(observationFamilyHeads.familyKey, observations.familyKey),
    eq(observationFamilyHeads.headObservationId, observations.id),
  );

  if (!predicate) {
    // Unreachable: three defined predicates never fold to undefined.
    throw new Error("[user-model] liveObservationHeadJoin produced an empty predicate");
  }

  return predicate;
}

/**
 * The live head of each of the user's families in `familyKeys`, by family key. A family with no
 * row has no entry.
 */
export async function readObservationFamilyHeads(
  userId: string,
  familyKeys: readonly string[],
): Promise<ReadonlyMap<string, Observation>> {
  if (familyKeys.length === 0) return new Map();

  const rows = await db()
    .select({ observation: observations })
    .from(observations)
    .innerJoin(observationFamilyHeads, liveObservationHeadJoin())
    .where(and(eq(observations.userId, userId), inArray(observations.familyKey, [...familyKeys])));

  return new Map(rows.map(({ observation }) => [observation.familyKey, observation]));
}

const OBSERVATION_APPEND_MAX_ATTEMPTS = 3;

const OBSERVATION_CHAIN_CONSTRAINTS = new Set([
  "observations_no_fork_idx",
  "observations_single_root_idx",
]);

export interface InsertObservationResult {
  /** The new row, or the existing one on dedup. */
  observation: Observation;
  /** True when identical evidence already existed and nothing was written. */
  deduped: boolean;
}

export interface AppendObservationFamilyMemberResult extends InsertObservationResult {
  status: "inserted" | "deduped";
}

/** The `keepHead` option kept the current head, and nothing was written. */
interface KeptHeadResult extends InsertObservationResult {
  status: "kept_head";
}

interface AppendObservationFamilyMemberOptions {
  /**
   * Keep the current head when this returns true, and write nothing. The check runs under the
   * family lock, so the order of two concurrent writers cannot change the result. A writer uses it
   * when two deliveries report one act and one of them must win, whichever arrives first.
   */
  readonly keepHead?: (head: Observation) => boolean;
  /**
   * Which members identical evidence dedups against. `family` (the default): any member, so the
   * same evidence is written one time per family. `head`: only the live head. Use `head` for a
   * family whose value can go back to an older value (A, then B, then A): the third write must
   * become the head, and a family-wide dedup would return the old A row and keep B as the head.
   * With `head`, the stored `evidenceHash` also binds the evidence to the head that it supersedes,
   * so each position in the chain has its own hash.
   */
  readonly dedup?: "family" | "head";
}

/**
 * The stored hash of a member under `dedup: "head"`. No-fork lets one row supersede a given head,
 * so two members with the same evidence get two hashes.
 */
function headScopedEvidenceHash(evidenceHash: string, supersedes: string | null): string {
  return sha256Canonical({ evidenceHash, supersedes });
}

export function isObservationAppendConflict(err: unknown): boolean {
  let sawUniqueViolation = false;
  let sawChainConstraint = false;

  for (const e of pgErrorChain(err)) {
    const message = e.message ?? "";
    sawUniqueViolation ||= e.code === PG_UNIQUE_VIOLATION || message.includes(PG_UNIQUE_VIOLATION);
    sawChainConstraint ||= Boolean(
      (e.constraint && OBSERVATION_CHAIN_CONSTRAINTS.has(e.constraint)) ||
      [...OBSERVATION_CHAIN_CONSTRAINTS].some((constraint) => message.includes(constraint)),
    );

    if (sawUniqueViolation && sawChainConstraint) return true;
  }

  return false;
}

async function lockObservationFamily(
  tx: DbTransaction,
  userId: string,
  familyKey: string,
): Promise<void> {
  const lockKey = `${userId}\u001f${familyKey}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
}

/**
 * The observation write boundary (ADR-0067 P1 hard gate). Nothing else may
 * `.insert(observations)`. In one transaction: parse against the full contract,
 * append with dedup on identical evidence (D4), and move the family head.
 * No-fork and single-root violations still throw, so the reducer can retry.
 */
export async function insertObservation(
  input: ObservationInsertInput,
  tx: DbTransaction | "own",
): Promise<InsertObservationResult> {
  const parsed = observationInsertSchema.parse(input);

  return tx === "own"
    ? db().transaction((ex) => insertParsed(parsed, ex))
    : insertParsed(parsed, tx);
}

/** The insert body for a value one exported entry already parsed. Module-private, so the P1 gate stays at the export. */
async function insertParsed(
  parsed: ObservationInsert,
  ex: DbTransaction,
): Promise<InsertObservationResult> {
  const [inserted] = await ex
    .insert(observations)
    .values({
      userId: parsed.userId,
      source: parsed.source,
      kind: parsed.kind,
      occurredAt: parsed.occurredAt,
      familyKey: parsed.familyKey,
      evidenceHash: parsed.evidenceHash,
      subjectIdentity: parsed.subjectIdentity,
      objectIdentity: parsed.objectIdentity ?? null,
      participants: parsed.participants,
      payload: parsed.payload,
      schemaVersion: parsed.schemaVersion,
      reducerVersion: parsed.reducerVersion,
      supersedesObservationId: parsed.supersedesObservationId ?? null,
    })
    // Dedup index only: no-fork and single-root violations must surface.
    .onConflictDoNothing({
      target: [observations.userId, observations.familyKey, observations.evidenceHash],
    })
    .returning();

  if (!inserted) {
    // Dedup: return the existing row; the head pointer stays.
    const [existing] = await ex
      .select()
      .from(observations)
      .where(
        and(
          eq(observations.userId, parsed.userId),
          eq(observations.familyKey, parsed.familyKey),
          eq(observations.evidenceHash, parsed.evidenceHash),
        ),
      )
      .limit(1);

    if (!existing) {
      // Only possible if the row was deleted between the two statements.
      throw new Error(
        "[user-model.insertObservation] dedup conflict but no existing observation found " +
          `(user=${parsed.userId}, family=${parsed.familyKey})`,
      );
    }

    return { observation: existing, deduped: true };
  }

  // The new row is the family's live member now.
  await ex
    .insert(observationFamilyHeads)
    .values({
      userId: parsed.userId,
      familyKey: parsed.familyKey,
      headObservationId: inserted.id,
    })
    .onConflictDoUpdate({
      target: [observationFamilyHeads.userId, observationFamilyHeads.familyKey],
      set: { headObservationId: inserted.id },
    });

  return { observation: inserted, deduped: false };
}

/**
 * Append a family member that supersedes the current head (ADR-0067 D4), and
 * retry when another writer wins the race.
 */
export async function appendObservationFamilyMember(
  input: ObservationInsertInput,
  options?: AppendObservationFamilyMemberOptions & { readonly keepHead?: undefined },
): Promise<AppendObservationFamilyMemberResult>;
/** Only a caller that passes `keepHead` can get `kept_head`. */
export async function appendObservationFamilyMember(
  input: ObservationInsertInput,
  options: AppendObservationFamilyMemberOptions,
): Promise<AppendObservationFamilyMemberResult | KeptHeadResult>;
export async function appendObservationFamilyMember(
  input: ObservationInsertInput,
  options: AppendObservationFamilyMemberOptions = {},
): Promise<AppendObservationFamilyMemberResult | KeptHeadResult> {
  const parsed = observationInsertSchema.parse(input);

  for (let attempt = 1; ; attempt++) {
    try {
      return await db().transaction((tx) => appendParsed(parsed, options, tx));
    } catch (err) {
      if (attempt >= OBSERVATION_APPEND_MAX_ATTEMPTS || !isObservationAppendConflict(err)) {
        throw err;
      }
    }
  }
}

/**
 * The same append in the caller's transaction, for a row that must commit with other writes. It
 * does not retry: the family lock orders the writers that use this module, and a chain conflict
 * aborts the caller's transaction. The family lock stays until that transaction ends, so a caller
 * that appends to many families must take them in one order.
 */
export async function appendObservationFamilyMemberInTx(
  input: ObservationInsertInput,
  tx: DbTransaction,
): Promise<InsertObservationResult> {
  return appendParsed(observationInsertSchema.parse(input), {}, tx);
}

async function appendParsed(
  parsed: ObservationInsert,
  options: AppendObservationFamilyMemberOptions,
  tx: DbTransaction,
): Promise<AppendObservationFamilyMemberResult | KeptHeadResult> {
  await lockObservationFamily(tx, parsed.userId, parsed.familyKey);

  const [head] = await tx
    .select({ headObservationId: observationFamilyHeads.headObservationId })
    .from(observationFamilyHeads)
    .where(
      and(
        eq(observationFamilyHeads.userId, parsed.userId),
        eq(observationFamilyHeads.familyKey, parsed.familyKey),
      ),
    )
    .limit(1);

  const headScoped = options.dedup === "head";

  const [current] =
    head && (options.keepHead || headScoped)
      ? await tx
          .select()
          .from(observations)
          .where(eq(observations.id, head.headObservationId))
          .limit(1)
      : [];

  if (current && options.keepHead?.(current)) {
    return { observation: current, deduped: false, status: "kept_head" as const };
  }

  const supersedes = head?.headObservationId ?? null;

  if (
    headScoped &&
    current &&
    current.evidenceHash ===
      headScopedEvidenceHash(parsed.evidenceHash, current.supersedesObservationId)
  ) {
    // The head holds this evidence: dedup, and the head stays.
    return { observation: current, deduped: true, status: "deduped" as const };
  }

  const result = await insertParsed(
    {
      ...parsed,
      evidenceHash: headScoped
        ? headScopedEvidenceHash(parsed.evidenceHash, supersedes)
        : parsed.evidenceHash,
      supersedesObservationId: supersedes,
    },
    tx,
  );

  return {
    ...result,
    status: result.deduped ? ("deduped" as const) : ("inserted" as const),
  };
}
