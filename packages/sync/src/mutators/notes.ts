import { statementIdSchema } from "@alfred/contracts";
import type { WriteTransaction } from "replicache";
import { z } from "zod";
import type { SyncedNote, SyncedNoteStatement } from "../schemas";
import { SYNC_MODEL } from "../sync-model";

// The acts of the user on a statement of a Note (memory.md sections 4.2, 5, and 6.1). A statement
// that the local row does not have is a no-op; the next pull fixes it.

const statementTargetSchema = z.object({
  noteId: z.string().min(1).max(100),
  statementId: statementIdSchema,
});

/** Longest text that an edit can give a statement. */
export const NOTE_STATEMENT_TEXT_MAX = 2_000;

export const noteStatementEditArgsSchema = statementTargetSchema.extend({
  /** Made by the client, so the optimistic statement and the stored one share one id. */
  newStatementId: statementIdSchema,
  text: z.string().trim().min(1).max(NOTE_STATEMENT_TEXT_MAX),
});

export type NoteStatementEditArgs = z.infer<typeof noteStatementEditArgsSchema>;

export const noteStatementForgetArgsSchema = statementTargetSchema;

export type NoteStatementForgetArgs = z.infer<typeof noteStatementForgetArgsSchema>;

export const noteStatementRejectArgsSchema = statementTargetSchema;

export type NoteStatementRejectArgs = z.infer<typeof noteStatementRejectArgsSchema>;

export const noteStatementSetPinnedArgsSchema = statementTargetSchema.extend({
  pinned: z.boolean(),
});

export type NoteStatementSetPinnedArgs = z.infer<typeof noteStatementSetPinnedArgsSchema>;

/** The room that `statement` takes from the pins. */
const pinnedSize = (statement: SyncedNoteStatement | null): number =>
  statement?.pinned ? statement.size : 0;

/** Replace one statement of the local row, or remove it with `null`. An empty Note does not sync. */
async function changeStatement(
  tx: WriteTransaction,
  { noteId, statementId }: z.infer<typeof statementTargetSchema>,
  change: (statement: SyncedNoteStatement) => SyncedNoteStatement | null,
): Promise<void> {
  const note = await SYNC_MODEL.note.get(tx, { id: noteId });
  const old = note?.statements.find(({ id }) => id === statementId);

  if (!note || !old) return;
  const next = change(old);

  const statements: SyncedNote["statements"] = note.statements.flatMap((one) =>
    one.id === statementId ? (next ?? []) : one,
  );

  if (statements.length === 0) {
    await SYNC_MODEL.note.del(tx, { id: noteId });

    return;
  }

  await SYNC_MODEL.note.put(tx, {
    ...note,
    statements,
    pinRoom: note.pinRoom === null ? null : note.pinRoom + pinnedSize(old) - pinnedSize(next),
  });
}

/** The size is an estimate until the next pull: the server measures the line in the prompt. */
export async function noteStatementEditClient(
  tx: WriteTransaction,
  args: NoteStatementEditArgs,
): Promise<void> {
  await changeStatement(tx, args, (old) =>
    old.text === args.text
      ? old
      : {
          id: args.newStatementId,
          text: args.text,
          mark: "user_said",
          pinned: old.pinned,
          size: Math.max(0, old.size + args.text.length - old.text.length),
          trueFrom: null,
          trueUntil: null,
        },
  );
}

export async function noteStatementForgetClient(
  tx: WriteTransaction,
  args: NoteStatementForgetArgs,
): Promise<void> {
  await changeStatement(tx, args, () => null);
}

export async function noteStatementRejectClient(
  tx: WriteTransaction,
  args: NoteStatementRejectArgs,
): Promise<void> {
  await changeStatement(tx, args, () => null);
}

export async function noteStatementSetPinnedClient(
  tx: WriteTransaction,
  args: NoteStatementSetPinnedArgs,
): Promise<void> {
  await changeStatement(tx, args, (old) => ({ ...old, pinned: args.pinned }));
}
