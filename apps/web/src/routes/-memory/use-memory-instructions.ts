import { SYNC_MODEL, type SyncedInstruction } from "@alfred/sync";
import { useCallback } from "react";
import type { ReadTransaction } from "replicache";
import { useReplicache } from "~/lib/replicache/context";
import { useReplicacheSubscription } from "~/lib/replicache/use-replicache-subscription";

interface MemoryInstructionsState {
  instructions: SyncedInstruction[];
  /** True until the first read of the local cache returns. */
  loading: boolean;
  /** False while the list is empty and no pull has filled it, so empty does not mean none. */
  synced: boolean;
  forgetInstruction: (instruction: SyncedInstruction) => Promise<void>;
}

const scanInstructions = (tx: ReadTransaction) => SYNC_MODEL.instruction.scan(tx);

const newestFirst = (rows: SyncedInstruction[]) =>
  rows.toSorted((a, b) => b.since.localeCompare(a.since));

/** The Instructions in force, one entry for each, in the user's words (ADR-0137 decision 4). */
export function useMemoryInstructions(): MemoryInstructionsState {
  const rep = useReplicache();
  const { data, loading, hasData } = useReplicacheSubscription(scanInstructions, newestFirst);

  const forgetInstruction = useCallback(
    async (instruction: SyncedInstruction): Promise<void> => {
      if (!rep) return;
      await rep.mutate.instructionForget({ entryId: instruction.id });
    },
    [rep],
  );

  return { instructions: data ?? [], loading, synced: hasData, forgetInstruction };
}
