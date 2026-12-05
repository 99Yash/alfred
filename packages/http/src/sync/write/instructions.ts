import { forgetStandingInstruction } from "@alfred/assistant/knowledge";
import type { DbTransaction } from "@alfred/db";
import type { InstructionForgetArgs } from "@alfred/sync";

/**
 * The memory page's forget. It takes the same path as the chat tool `forget_instruction`: the
 * capture lock, every active row with the same words, and one observation for each retired row.
 * An Instruction that is no longer in force is a no-op.
 */
export async function instructionForget(
  tx: DbTransaction,
  args: InstructionForgetArgs,
  userId: string,
): Promise<void> {
  await forgetStandingInstruction({
    userId,
    factId: args.instructionId,
    source: { kind: "user" },
    exec: tx,
  });
}
