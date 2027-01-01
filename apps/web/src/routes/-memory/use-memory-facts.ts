import { SYNC_MODEL, type SyncedFact } from "@alfred/sync";
import type { ReadTransaction } from "replicache";
import { useReplicacheSubscription } from "~/lib/replicache/use-replicache-subscription";

interface MemoryFactsState {
  facts: SyncedFact[];
  loading: boolean;
  error: string | null;
  retry: () => void;
}

const scanFacts = (tx: ReadTransaction) => SYNC_MODEL.fact.scan(tx);

const newestFirst = (facts: SyncedFact[]) =>
  facts.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));

/** The claims that wait for the user. A confirmed one is a statement of a Note. */
export function useMemoryFacts(): MemoryFactsState {
  const { data, loading, error, retry } = useReplicacheSubscription(scanFacts, newestFirst);

  return { facts: data ?? [], loading, error, retry };
}
