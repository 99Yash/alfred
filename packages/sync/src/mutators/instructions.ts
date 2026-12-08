import type { WriteTransaction } from "replicache";
import { z } from "zod";
import { SYNC_MODEL } from "../sync-model";

// Instruction mutators (ADR-0137 decision 4). Edit stays in chat (`alfred.instructions.edit`).

export const instructionForgetArgsSchema = z.object({
  /** The `id` of the synced Instruction: its entry id, not a row id. */
  entryId: z.string().min(1).max(100),
});

export type InstructionForgetArgs = z.infer<typeof instructionForgetArgsSchema>;

/**
 * Delete locally: a forgotten Instruction does not sync. The entry stands for every stored row of
 * the Instruction, and the server retires each of them.
 */
export async function instructionForgetClient(
  tx: WriteTransaction,
  args: InstructionForgetArgs,
): Promise<void> {
  await SYNC_MODEL.instruction.del(tx, { id: args.entryId });
}
