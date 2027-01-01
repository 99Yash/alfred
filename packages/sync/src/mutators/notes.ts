import { statementIdSchema, wordsKey } from "@alfred/contracts";
import type { WriteTransaction } from "replicache";
import { z } from "zod";
import type { SyncedNote, SyncedNoteStatement } from "../schemas";
import { SYNC_MODEL } from "../sync-model";

// The acts of the user on a statement of a Note (memory.md sections 4.2, 5, and 6.1). A statement
// that the local row does not have is a no-op; the next pull fixes it.

/** The part of a transaction that these acts use. */
type NoteTransaction = Pick<WriteTransaction, "get" | "set" | "del">;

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

/** The characters that the pins take, without a pin that the server did not measure yet. */
const measuredPins = (statements: readonly SyncedNoteStatement[]): number =>
  statements.reduce((sum, { pinned, size }) => (pinned ? sum + (size ?? 0) : sum), 0);

/** Whether the front of the user Note has room for the pin of a statement. */
export type PinFit = "fits" | "no_room" | "not_measured";

/**
 * The one rule for a new pin on the client. `pinRoom` does not count a pin with no size, so the room
 * is not known while the Note has one. A Note with no `pinRoom` cannot have pins.
 *
 * The server checks again. When two tabs pin at the same time, it can refuse the second pin, and the
 * next pull removes that pin with no message.
 */
export function pinFit(
  { pinRoom, statements }: Pick<SyncedNote, "pinRoom" | "statements">,
  { size }: Pick<SyncedNoteStatement, "size">,
): PinFit {
  if (pinRoom === null) return "no_room";

  if (size === null || statements.some((one) => one.pinned && one.size === null)) {
    return "not_measured";
  }

  return size <= pinRoom ? "fits" : "no_room";
}

/** Change the statements of the local row. An empty Note does not sync, so its row goes away. */
async function changeStatements(
  tx: NoteTransaction,
  { noteId, statementId }: z.infer<typeof statementTargetSchema>,
  change: (
    statements: readonly SyncedNoteStatement[],
    target: SyncedNoteStatement,
  ) => SyncedNoteStatement[],
): Promise<void> {
  const note = await SYNC_MODEL.note.get(tx, { id: noteId });
  const target = note?.statements.find(({ id }) => id === statementId);

  if (!note || !target) return;
  const statements = change(note.statements, target);

  if (statements.length === 0) {
    await SYNC_MODEL.note.del(tx, { id: noteId });

    return;
  }

  await SYNC_MODEL.note.put(tx, {
    ...note,
    statements,
    pinRoom:
      note.pinRoom === null
        ? null
        : note.pinRoom + measuredPins(note.statements) - measuredPins(statements),
  });
}

const sameWords = (a: SyncedNoteStatement, b: SyncedNoteStatement): boolean =>
  wordsKey(a.text) === wordsKey(b.text);

/**
 * The new words replace each statement with the old words, and they keep the pin. They have no size
 * until the next pull: only the server measures.
 */
export async function noteStatementEditClient(
  tx: NoteTransaction,
  args: NoteStatementEditArgs,
): Promise<void> {
  await changeStatements(tx, args, (statements, target) =>
    target.text === args.text
      ? [...statements]
      : statements.flatMap((one): SyncedNoteStatement[] => {
          if (one.id !== target.id) return sameWords(one, target) ? [] : [one];

          return [
            {
              id: args.newStatementId,
              text: args.text,
              mark: "user_said",
              pinned: statements.some((old) => old.pinned && sameWords(old, target)),
              size: null,
              trueFrom: null,
              trueUntil: null,
            },
          ];
        }),
  );
}

/** End each statement of the Note that has the words of the target, as the server does. */
const withoutWords = (
  statements: readonly SyncedNoteStatement[],
  target: SyncedNoteStatement,
): SyncedNoteStatement[] => statements.filter((one) => !sameWords(one, target));

export async function noteStatementForgetClient(
  tx: NoteTransaction,
  args: NoteStatementForgetArgs,
): Promise<void> {
  await changeStatements(tx, args, withoutWords);
}

export async function noteStatementRejectClient(
  tx: NoteTransaction,
  args: NoteStatementRejectArgs,
): Promise<void> {
  await changeStatements(tx, args, withoutWords);
}

export async function noteStatementSetPinnedClient(
  tx: NoteTransaction,
  args: NoteStatementSetPinnedArgs,
): Promise<void> {
  await changeStatements(tx, args, (statements, target) =>
    statements.map((one) => (one.id === target.id ? { ...one, pinned: args.pinned } : one)),
  );
}
