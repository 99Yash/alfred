import {
  confirmFact,
  forgetStandingInstruction,
  isInstructionRow,
  rejectFact,
} from "@alfred/assistant/knowledge";
import type { DbTransaction } from "@alfred/db";
import type { FactConfirmArgs, FactRejectArgs } from "@alfred/sync";

/**
 * Each mutator runs in a savepoint; on failure the LMID still advances, unless the database failure is
 * retryable, which fails the push. The fact owner in
 * `@alfred/assistant/knowledge` runs on the savepoint `tx`; push pokes after commit.
 */

/** Confirm a `proposed` row at the version the user saw. A repeat or a changed row is a no-op. */
export async function factConfirm(
  tx: DbTransaction,
  args: FactConfirmArgs,
  userId: string,
): Promise<void> {
  await confirmFact({
    factId: args.factId,
    userId,
    seenRowVersion: args.seenRowVersion,
    exec: tx,
  });
}

/**
 * Reject a `proposed` row at the version the user saw. A repeat or a changed row is a no-op.
 * Also record the (key, value) signature so extraction does not propose it again (ADR-0019).
 * A tab from before the Instructions move (schema version 2) can queue a reject of an Instruction.
 * That reject takes the Instruction's forget path, so the Instruction leaves force.
 */
export async function factReject(
  tx: DbTransaction,
  args: FactRejectArgs,
  userId: string,
): Promise<void> {
  if (await isInstructionRow(tx, userId, args.factId)) {
    await forgetStandingInstruction({
      userId,
      factId: args.factId,
      reason: args.reason ?? null,
      source: { kind: "user" },
      exec: tx,
    });

    return;
  }

  await rejectFact({
    factId: args.factId,
    userId,
    reason: args.reason ? { note: args.reason } : undefined,
    seenRowVersion: args.seenRowVersion,
    exec: tx,
  });
}
