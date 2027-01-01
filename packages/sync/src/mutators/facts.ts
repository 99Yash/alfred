import type { WriteTransaction } from "replicache";
import { z } from "zod";
import { SYNC_MODEL } from "../sync-model";
import type { SyncedFact } from "../schemas";

// Fact mutators (ADR-0019). A missing local row is a no-op; the next pull fixes it.

export const factConfirmArgsSchema = z.object({
  factId: z.string().min(1).max(100),
  /**
   * The `claimVersion` of the row that the user saw when they confirmed. The server confirms only
   * that version, so a confirm never lands on a claim that changed after the user read it.
   */
  seenRowVersion: z.number().int().min(0),
});

export type FactConfirmArgs = z.infer<typeof factConfirmArgsSchema>;

export const factRejectArgsSchema = z.object({
  factId: z.string().min(1).max(100),
  reason: z.string().max(2_000).optional(),
  /**
   * The `claimVersion` of the row that the user saw. Without it, which is the case in a tab from
   * before this field, the server still rejects only a claim that waits for the user.
   */
  seenRowVersion: z.number().int().min(0).optional(),
});

export type FactRejectArgs = z.infer<typeof factRejectArgsSchema>;

async function readFact(tx: WriteTransaction, factId: string): Promise<SyncedFact | null> {
  return SYNC_MODEL.fact.get(tx, { id: factId });
}

/** Delete locally: a confirmed claim is a statement of a Note, and the next pull gives it. */
export async function factConfirmClient(
  tx: WriteTransaction,
  args: FactConfirmArgs,
): Promise<void> {
  const fact = await readFact(tx, args.factId);

  if (!fact) return;

  if (fact.claimVersion !== args.seenRowVersion) return;
  await SYNC_MODEL.fact.del(tx, { id: args.factId });
}

/** Delete locally: `rejected` rows do not sync. */
export async function factRejectClient(tx: WriteTransaction, args: FactRejectArgs): Promise<void> {
  const fact = await readFact(tx, args.factId);

  if (!fact) return;

  if (args.seenRowVersion !== undefined && fact.claimVersion !== args.seenRowVersion) return;
  await SYNC_MODEL.fact.del(tx, { id: args.factId });
}
