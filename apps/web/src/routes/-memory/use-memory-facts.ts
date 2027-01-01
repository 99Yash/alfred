import { SYNC_MODEL, type SyncedFact } from "@alfred/sync";
import { useCallback } from "react";
import type { ReadTransaction } from "replicache";
import { useReplicache } from "~/lib/replicache/context";
import { useReplicacheSubscription } from "~/lib/replicache/use-replicache-subscription";

interface MemoryFactsState {
  facts: SyncedFact[];
  loading: boolean;
  error: string | null;
  initialPullPending: boolean;
  retry: () => void;
  confirmFact: (fact: SyncedFact) => Promise<void>;
  rejectFact: (id: string) => Promise<void>;
}

const scanFacts = (tx: ReadTransaction) => SYNC_MODEL.fact.scan(tx);

const newestFirst = (facts: SyncedFact[]) =>
  facts.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));

/** The claims that wait for the user. A confirmed one is a statement of a Note. */
export function useMemoryFacts(): MemoryFactsState {
  const rep = useReplicache();

  const { data, loading, error, initialPullPending, retry } = useReplicacheSubscription(
    scanFacts,
    newestFirst,
  );

  // The confirm carries the version of the row that the user saw, so it binds to that claim.
  const confirmFact = useCallback(
    async (fact: SyncedFact): Promise<void> => {
      if (!rep) return;
      await rep.mutate.factConfirm({ factId: fact.id, seenRowVersion: fact.rowVersion });
    },
    [rep],
  );

  const rejectFact = useCallback(
    async (id: string): Promise<void> => {
      if (!rep) return;
      await rep.mutate.factReject({ factId: id });
    },
    [rep],
  );

  return {
    facts: data ?? [],
    loading,
    error,
    initialPullPending,
    retry,
    confirmFact,
    rejectFact,
  };
}
