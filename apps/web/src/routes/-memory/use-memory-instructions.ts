import { SYNC_MODEL, type SyncedInstruction } from "@alfred/sync";
import type { ReadTransaction } from "replicache";
import { useReplicacheSubscription } from "~/lib/replicache/use-replicache-subscription";

interface MemoryInstructionsState {
  instructions: SyncedInstruction[];
  /** True until the first read of the local cache returns. */
  loading: boolean;
  /** False while the list is empty and no pull has filled it, so empty does not mean none. */
  synced: boolean;
}

const scanInstructions = (tx: ReadTransaction) => SYNC_MODEL.instruction.scan(tx);

const newestFirst = (rows: SyncedInstruction[]) =>
  rows.toSorted((a, b) => b.since.localeCompare(a.since));

/** The Instructions in force, one entry for each, in the user's words (ADR-0137 decision 4). */
export function useMemoryInstructions(): MemoryInstructionsState {
  const { data, loading, hasData } = useReplicacheSubscription(scanInstructions, newestFirst);

  return { instructions: data ?? [], loading, synced: hasData };
}
