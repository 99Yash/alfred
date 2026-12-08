import { forgetInstructionEntry } from "@alfred/assistant/knowledge";
import type { DbTransaction } from "@alfred/db";
import type { InstructionForgetArgs } from "@alfred/sync";

/**
 * The memory page's forget. It takes the same path as the chat tool `alfred.instructions.retire`: the
 * capture lock, every active row of the Instruction, and one observation for each retired row.
 * An Instruction that is no longer in force is a no-op.
 */
export async function instructionForget(
  tx: DbTransaction,
  args: InstructionForgetArgs,
  userId: string,
): Promise<void> {
  await forgetInstructionEntry({
    userId,
    entryId: args.entryId,
    source: { kind: "user" },
    exec: tx,
  });
}
