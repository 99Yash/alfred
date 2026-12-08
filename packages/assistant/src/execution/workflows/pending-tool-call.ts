import { currentToolName } from "@alfred/contracts";
import { z } from "zod";

/**
 * A tool call the model requested but that is not yet dispatched. Chat extends it with
 * `segmentIndex`.
 *
 * A checkpoint is a row that a run reads to act, so `toolName` never holds an old name (run-surface.md
 * decision 16). It can hold a name that no tool has: dispatch reports it as an unknown tool. Each
 * writer sets it with {@link pendingToolName}.
 */
export const pendingToolCallSchema = z.object({
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  input: z.unknown(),
});

/**
 * The name that a checkpoint saves for a call of the model. The model can still send an old name,
 * and the SDK returns an undeclared call. So an old name becomes its path, and any other name stays
 * as the model sent it. The transcript keeps the name that the model sent.
 */
export function pendingToolName(modelToolName: string): string {
  return currentToolName(modelToolName) ?? modelToolName;
}
