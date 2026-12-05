import type { WriteTransaction } from "replicache";
import { z } from "zod";
import { SYNC_MODEL } from "../sync-model";

// Instruction mutators (ADR-0137 decision 4). Edit stays in chat (`edit_instruction`).

export const instructionForgetArgsSchema = z.object({
  instructionId: z.string().min(1).max(100),
});

export type InstructionForgetArgs = z.infer<typeof instructionForgetArgsSchema>;

/**
 * Delete locally: a forgotten row does not sync. The server also retires each active row with the
 * same words, and the next pull removes them here.
 */
export async function instructionForgetClient(
  tx: WriteTransaction,
  args: InstructionForgetArgs,
): Promise<void> {
  await SYNC_MODEL.instruction.del(tx, { id: args.instructionId });
}
