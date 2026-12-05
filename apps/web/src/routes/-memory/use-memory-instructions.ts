import { SYNC_MODEL, type SyncedInstruction } from "@alfred/sync";
import { useCallback } from "react";
import type { ReadTransaction } from "replicache";
import { useReplicache } from "~/lib/replicache/context";
import { useReplicacheSubscription } from "~/lib/replicache/use-replicache-subscription";

interface MemoryInstructionsState {
  instructions: SyncedInstruction[];
  forgetInstruction: (id: string) => Promise<void>;
}

const scanInstructions = (tx: ReadTransaction) => SYNC_MODEL.instruction.scan(tx);

const newestFirst = (rows: SyncedInstruction[]) =>
  rows.toSorted((a, b) => b.saidAt.localeCompare(a.saidAt));

/** The Instructions in force, in the user's words (ADR-0137 decision 4). */
export function useMemoryInstructions(): MemoryInstructionsState {
  const rep = useReplicache();
  const { data } = useReplicacheSubscription(scanInstructions, newestFirst);

  const forgetInstruction = useCallback(
    async (id: string): Promise<void> => {
      if (!rep) return;
      await rep.mutate.instructionForget({ instructionId: id });
    },
    [rep],
  );

  return { instructions: data ?? [], forgetInstruction };
}
