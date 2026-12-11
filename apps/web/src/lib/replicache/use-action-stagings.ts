import { SYNC_MODEL, type SyncedActionStaging } from "@alfred/sync";
import type { ReadTransaction } from "replicache";
import { toStagedRow, type StagedRow } from "~/components/approvals/ask-user";
import { useReplicacheSubscription } from "./use-replicache-subscription";

function scanActionStagings(tx: ReadTransaction): Promise<SyncedActionStaging[]> {
  return SYNC_MODEL.actionstaging.scan(tx);
}

/** Runs one time per synced change, so each row is classified in one place. */
function toRowsNewestFirst(values: SyncedActionStaging[]): StagedRow[] {
  return values.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt)).map(toStagedRow);
}

/** One array while nothing has loaded, so a memo over `rows` does not rerun on each render. */
const NO_ROWS: StagedRow[] = [];

/**
 * Pending cards for each chat thread. A thread "needs you" when it has one or more. A workflow
 * run's card has no thread, so only the Approvals badge counts it.
 */
export function pendingCardsByThread(rows: readonly StagedRow[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();

  for (const { staging } of rows) {
    if (staging.threadId) counts.set(staging.threadId, (counts.get(staging.threadId) ?? 0) + 1);
  }

  return counts;
}

export interface ActionStagingsState {
  /** Pending approvals, newest first, each classified as a question or a write. */
  rows: StagedRow[];
  loading: boolean;
  error: string | null;
  retry: () => void;
}

/** Pending approvals. The server syncs only pending rows that need approval, so no filter here. */
export function useActionStagings(): ActionStagingsState {
  const { data, loading, error, retry } = useReplicacheSubscription(
    scanActionStagings,
    toRowsNewestFirst,
  );

  return { rows: data ?? NO_ROWS, loading, error, retry };
}
