import { keyGuard } from "@alfred/contracts";
import { logger } from "@alfred/logging";
import { db } from "@alfred/db";
import { runAtomic } from "@alfred/db/helpers";
import { isRetryableTransactionError } from "@alfred/db/pg-errors";
import { replicacheClient, replicacheClientGroup } from "@alfred/db/schemas";
import type { MutatorName } from "@alfred/sync";
import { eq, sql } from "drizzle-orm";
import { publishPolicyBust } from "@alfred/assistant/action-policies";
import { emitReplicachePokes } from "@alfred/assistant/triggers";
import { enqueueTriageRelabel } from "@alfred/assistant/connections/ingestion";
import { MutatorForbiddenError } from "./authz";
import type { ReplicacheModel } from "./model";
import { serverMutators, type MutatorFollowUp, type MutatorResult } from "./write";
import type { DbTransaction } from "@alfred/db";

// Only the empty success body. Replicache's `ClientStateNotFound` and
// `VersionNotSupported` push errors are never sent: the route schema rejects
// any `pushVersion` but 1, and `handlePush` binds an unknown client group
// instead of refusing it.
export type PushResponse = Record<string, never>;

const isKnownMutator = keyGuard(serverMutators);

// The push handler owns the outer transaction; `advanceLMID`/`getLMID` and the
// per-mutation savepoint (`subTx`) all run against a `DbTransaction`, never a
// pooled `db()` handle.
type MutationOutcome = { applied: boolean; followUps: MutatorFollowUp[] };

/**
 * Validate and apply one mutation against its registry entry.
 *
 * `K` flows through a single lookup into `serverMutators` (a mapped template
 * over `MutatorName`), so the entry's arg schema and runner share one args
 * type: `parsed.data` is exactly what `entry.run` declares — no cast, and no
 * runtime path reads to recover fields later. Post-commit work comes back as
 * typed follow-up descriptors harvested by the entry itself.
 */
async function applyMutation<K extends MutatorName>(
  tx: DbTransaction,
  mutatorName: K,
  rawArgs: unknown,
  userId: string,
): Promise<MutationOutcome> {
  const outcome: MutationOutcome = { applied: false, followUps: [] };
  const entry = serverMutators[mutatorName];
  const parsed = entry.args.safeParse(rawArgs);

  if (!parsed.success) {
    logger.warn({ mutatorName, issues: parsed.error.issues }, "[replicache:push] invalid args for");

    return outcome;
  }

  let mutatorResult: MutatorResult;

  try {
    // Savepoint isolates mutator failures so one bad mutation doesn't
    // poison the whole batch. A throw rolls back every write of the mutator.
    mutatorResult = await runAtomic(tx, (subTx: DbTransaction) =>
      entry.run(subTx, parsed.data, userId),
    );
  } catch (err) {
    // A deadlock is not a fault of the mutation. An advance of the LMID would acknowledge a write
    // that does not exist, so the push fails as a whole and the client sends it again.
    if (isRetryableTransactionError(err)) throw err;

    if (err instanceof MutatorForbiddenError) {
      logger.warn({ err, mutatorName }, "[replicache:push] ACL rejected");
    } else {
      logger.error({ err, mutatorName }, "[replicache:push] mutator crashed");
    }

    return outcome;
  }

  if (mutatorResult && !mutatorResult.applied) return outcome;

  outcome.applied = true;

  if (entry.followUp) outcome.followUps = entry.followUp(userId, parsed.data);

  if (mutatorResult?.followUps) {
    outcome.followUps = outcome.followUps.concat(mutatorResult.followUps);
  }

  return outcome;
}

/**
 * One push at a time for a user. A push holds the locks of each mutation until it commits, and two
 * tabs can send the same rows in a different order. With this lock first, no two pushes of a user
 * wait for each other. A background writer can still deadlock with a push: see `applyMutation`.
 */
async function lockUserPushes(tx: DbTransaction, userId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`replicache-push:${userId}`}, 0))`,
  );
}

async function advanceLMID(
  tx: DbTransaction,
  clientGroupID: string,
  clientID: string,
  newId: number,
): Promise<void> {
  await tx
    .insert(replicacheClient)
    .values({
      id: clientID,
      clientGroupId: clientGroupID,
      lastMutationId: newId,
      lastModified: new Date(),
    })
    .onConflictDoUpdate({
      target: replicacheClient.id,
      set: { lastMutationId: newId, lastModified: new Date() },
      setWhere: sql`${replicacheClient.lastMutationId} < ${newId}`,
    });
}

async function getLMID(tx: DbTransaction, clientID: string): Promise<number> {
  const [row] = await tx
    .select({ lmid: replicacheClient.lastMutationId })
    .from(replicacheClient)
    .where(eq(replicacheClient.id, clientID));

  return row?.lmid ?? 0;
}

export async function handlePush(
  userId: string,
  body: ReplicacheModel.Push,
): Promise<PushResponse | { forbidden: true }> {
  const { clientGroupID, mutations } = body;

  // Entire push runs inside one transaction: clientGroup bind + all mutation
  // writes + LMID advances. Per-mutation failures are isolated via savepoints, except a
  // retryable database failure, which rolls back the push and leaves each LMID as it was.
  const outcome = await db().transaction<
    { forbidden: true } | { forbidden: false; needsPoke: boolean; followUps: MutatorFollowUp[] }
  >(async (tx) => {
    await lockUserPushes(tx, userId);

    const [group] = await tx
      .select()
      .from(replicacheClientGroup)
      .where(eq(replicacheClientGroup.id, clientGroupID));

    if (group) {
      if (group.userId !== userId) return { forbidden: true };
    } else {
      // Race: a concurrent first-push may have already inserted this clientGroup
      // under a different user. onConflictDoNothing silently succeeds, so re-read
      // and verify ownership before proceeding.
      const [insertedGroup] = await tx
        .insert(replicacheClientGroup)
        .values({ id: clientGroupID, userId, cvrVersion: 0 })
        .onConflictDoNothing()
        .returning();

      const storedGroup =
        insertedGroup ??
        (
          await tx
            .select()
            .from(replicacheClientGroup)
            .where(eq(replicacheClientGroup.id, clientGroupID))
        )[0];

      if (!storedGroup || storedGroup.userId !== userId) return { forbidden: true };
    }

    let needsPoke = false;
    let followUps: MutatorFollowUp[] = [];

    for (const mutation of mutations) {
      if (!isKnownMutator(mutation.name)) {
        await advanceLMID(tx, clientGroupID, mutation.clientID, mutation.id);
        logger.warn(
          { mutatorName: mutation.name },
          "[replicache:push] unknown mutator — LMID advanced to drop it",
        );
        continue;
      }

      const lastMutationId = await getLMID(tx, mutation.clientID);

      if (mutation.id <= lastMutationId) {
        // Already applied — Replicache retries produce duplicates by design.
        continue;
      }

      const result = await applyMutation(tx, mutation.name, mutation.args, userId);

      // Advance LMID for a mutation that failed on its own terms, so the client doesn't re-queue
      // it forever.
      await advanceLMID(tx, clientGroupID, mutation.clientID, mutation.id);

      if (result.applied) {
        needsPoke = true;
        followUps = followUps.concat(result.followUps);
      }
    }

    return { forbidden: false, needsPoke, followUps };
  });

  if (outcome.forbidden) return { forbidden: true };

  // Poke AFTER the transaction commits so the client's pull sees the committed data.
  if (outcome.needsPoke) {
    try {
      emitReplicachePokes([userId]);
    } catch (err) {
      logger.warn({ err }, "[replicache:push] poke failed");
    }
  }

  // Bust the dispatcher's in-process policy cache across all instances AFTER
  // commit, so a gated→autonomy flip takes effect on the next dispatched tool
  // call. Best-effort (publishPolicyBust swallows Redis blips internally).
  // Once per push, however many policy flips the batch carried.
  if (outcome.followUps.some((f) => f.kind === "bustPolicyCache")) {
    await publishPolicyBust(userId);
  }

  // The cancels of a thread delete committed with the delete. These are their side effects
  // (notifications, queue cleanup). They come before the enqueue below, which can wait on Redis.
  for (const f of outcome.followUps) {
    if (f.kind !== "dischargeThreadDelete") continue;

    try {
      await f.afterCommit();
    } catch (err) {
      logger.warn({ err }, "[replicache:push] after-commit work of a thread delete failed");
    }
  }

  // Everything below runs off the request path's critical data path, but the
  // ENQUEUE calls do not, and they are not bounded: BullMQ shares the
  // connection it is handed, so an `add` is an ordinary command on a
  // `"queue"`-kind handle, which `@alfred/db/redis` documents as unbounded in
  // every case. During a Redis outage each `await` below waits indefinitely and
  // its `catch` is unreachable. Every job is idempotent, so a lost enqueue
  // self-heals on the next override/classify/account sweep.

  // Reconcile overridden threads' Gmail labels: the DB tag committed above; the
  // relabel JOB converges Gmail.
  for (const f of outcome.followUps) {
    if (f.kind !== "relabelThread") continue;

    try {
      await enqueueTriageRelabel(userId, f.sourceThreadId);
    } catch (err) {
      logger.warn({ err }, "[replicache:push] triage relabel enqueue failed");
    }
  }

  return {};
}
