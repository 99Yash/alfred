import { SYNC_MODEL, type SyncedNote } from "@alfred/sync";
import type { ReadTransaction } from "replicache";
import { useReplicacheSubscription } from "~/lib/replicache/use-replicache-subscription";

interface MemoryNotesState {
  /** Null when the user Note has no statement that holds. */
  userNote: SyncedNote | null;
  /** The Notes about people, things, and matters, by title. */
  otherNotes: SyncedNote[];
  loading: boolean;
  /** False while the list is empty and no pull has filled it, so empty does not mean none. */
  synced: boolean;
}

const scanNotes = (tx: ReadTransaction) => SYNC_MODEL.note.scan(tx);

const byTitle = (notes: SyncedNote[]) => notes.toSorted((a, b) => a.title.localeCompare(b.title));

/** The live Notes of the memory page. */
export function useMemoryNotes(): MemoryNotesState {
  const { data, loading, hasData } = useReplicacheSubscription(scanNotes, byTitle);
  const notes = data ?? [];

  return {
    userNote: notes.find(({ subject }) => subject === "user") ?? null,
    otherNotes: notes.filter(({ subject }) => subject !== "user"),
    loading,
    synced: hasData,
  };
}
