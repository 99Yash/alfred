import { newStatementId } from "@alfred/contracts";
import { SYNC_MODEL, type SyncedNote, type SyncedNoteStatement } from "@alfred/sync";
import { useMemo } from "react";
import type { ReadTransaction } from "replicache";
import { useReplicache } from "~/lib/replicache/context";
import { useReplicacheSubscription } from "~/lib/replicache/use-replicache-subscription";

/** The acts of the user on one statement (memory.md sections 4.2 and 6.1). */
export interface StatementActs {
  edit: (note: SyncedNote, statement: SyncedNoteStatement, text: string) => void;
  setPinned: (note: SyncedNote, statement: SyncedNoteStatement, pinned: boolean) => void;
  /** Stop all use of the words. It does not say that they are false. */
  forget: (note: SyncedNote, statement: SyncedNoteStatement) => void;
  /** Keep that the words are not true, so Alfred does not conclude them again. */
  reject: (note: SyncedNote, statement: SyncedNoteStatement) => void;
}

interface MemoryNotesState {
  /** Null when the user Note has no statement that holds. */
  userNote: SyncedNote | null;
  /** The Notes about people, things, and matters, by title. */
  otherNotes: SyncedNote[];
  loading: boolean;
  /** False while the list is empty and no pull has filled it, so empty does not mean none. */
  synced: boolean;
  acts: StatementActs;
}

const scanNotes = (tx: ReadTransaction) => SYNC_MODEL.note.scan(tx);

const byTitle = (notes: SyncedNote[]) => notes.toSorted((a, b) => a.title.localeCompare(b.title));

/** The live Notes of the memory page. */
export function useMemoryNotes(): MemoryNotesState {
  const rep = useReplicache();
  const { data, loading, hasData } = useReplicacheSubscription(scanNotes, byTitle);

  const acts = useMemo((): StatementActs => {
    const target = (note: SyncedNote, statement: SyncedNoteStatement) => ({
      noteId: note.id,
      statementId: statement.id,
    });

    return {
      edit: (note, statement, text) =>
        void rep?.mutate.noteStatementEdit({
          ...target(note, statement),
          newStatementId: newStatementId(),
          text,
        }),
      setPinned: (note, statement, pinned) =>
        void rep?.mutate.noteStatementSetPinned({ ...target(note, statement), pinned }),
      forget: (note, statement) => void rep?.mutate.noteStatementForget(target(note, statement)),
      reject: (note, statement) => void rep?.mutate.noteStatementReject(target(note, statement)),
    };
  }, [rep]);

  const notes = data ?? [];

  return {
    userNote: notes.find(({ subject }) => subject === "user") ?? null,
    otherNotes: notes.filter(({ subject }) => subject !== "user"),
    loading,
    synced: hasData,
    acts,
  };
}
