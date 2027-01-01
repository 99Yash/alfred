import {
  editNoteStatement,
  forgetNoteStatement,
  rejectNoteStatement,
  setNoteStatementPinned,
} from "@alfred/assistant/knowledge";
import type { DbTransaction } from "@alfred/db";
import type {
  NoteStatementEditArgs,
  NoteStatementForgetArgs,
  NoteStatementRejectArgs,
  NoteStatementSetPinnedArgs,
} from "@alfred/sync";

/**
 * The acts of the user on a statement (`knowledge/note-writes.ts`). Each one is a no-op on a
 * statement that is not active now, so a repeat is safe.
 */

export async function noteStatementEdit(
  tx: DbTransaction,
  args: NoteStatementEditArgs,
  userId: string,
): Promise<void> {
  await editNoteStatement(tx, { ...args, userId });
}

export async function noteStatementForget(
  tx: DbTransaction,
  args: NoteStatementForgetArgs,
  userId: string,
): Promise<void> {
  await forgetNoteStatement(tx, { ...args, userId });
}

export async function noteStatementReject(
  tx: DbTransaction,
  args: NoteStatementRejectArgs,
  userId: string,
): Promise<void> {
  await rejectNoteStatement(tx, { ...args, userId });
}

/** A pin that does not fit throws, so the push drops it and the next pull shows the stored pins. */
export async function noteStatementSetPinned(
  tx: DbTransaction,
  args: NoteStatementSetPinnedArgs,
  userId: string,
): Promise<void> {
  await setNoteStatementPinned(tx, { ...args, userId });
}
