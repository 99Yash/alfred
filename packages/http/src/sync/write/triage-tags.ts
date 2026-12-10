import type { TriageTagOverrideArgs } from "@alfred/sync";
import { writeTriageCorrection } from "@alfred/assistant/triage";
import type { DbTransaction } from "@alfred/db";

// No Gmail IO here: the label syncs after commit (rfc-triage-tags.md).

/** A correction from the rail. No-op before the first classification. */
export async function triageTagOverride(
  tx: DbTransaction,
  args: TriageTagOverrideArgs,
  userId: string,
): Promise<{ applied: boolean }> {
  return writeTriageCorrection(tx, {
    userId,
    sourceThreadId: args.threadId,
    category: args.category,
  });
}
