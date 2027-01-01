import { memoryPageEdit } from "@alfred/contracts";
import {
  FORGOTTEN_REASON,
  noteHeaderSchema,
  noteStatementSchema,
  noteStatementsSchema,
  type NoteStatement,
  type StatementId,
} from "@alfred/contracts/notes";
import type { DbTransaction } from "@alfred/db";
import { notes, userFacts, type Note } from "@alfred/db/schemas";
import { and, eq, isNull, sql } from "drizzle-orm";
import { claimProducer, closeEditedClaim, rejectClaim } from "./facts";
import { userNoteRoom } from "./note-reads";
import { latestPins, livePins, lockNotes, readWriteTime, writeNoteVersions } from "./note-versions";

/**
 * The acts of the user on a statement, from the memory page (memory.md sections 4.2, 5, and 6.1).
 * Each one writes the next version of the Note at once. A statement that came from a claim also ends
 * that claim in the same transaction, so a reader of `user_facts` never gives a value that the user
 * corrected.
 *
 * An act on a statement that is not active any more changes nothing, so a repeat is safe. Each
 * function runs on the transaction of the push, and the push pokes after the commit.
 */

/** The statement that the user acts on. */
export interface StatementTarget {
  userId: string;
  noteId: string;
  statementId: StatementId;
}

/** The current Note of an act, under the lock. */
interface NoteChange {
  statement: NoteStatement;
  statements: readonly NoteStatement[];
  pins: readonly StatementId[];
  subject: Note["subject"];
  at: Date;
}

interface NextParts {
  statements?: readonly NoteStatement[];
  pins?: readonly StatementId[];
}

async function readCurrentNote(
  tx: DbTransaction,
  { userId, noteId }: StatementTarget,
): Promise<Note | undefined> {
  const [row] = await tx
    .select()
    .from(notes)
    .where(and(eq(notes.userId, userId), eq(notes.noteId, noteId), isNull(notes.supersededAt)));

  return row;
}

const activeIn = (row: Note | undefined, id: StatementId): NoteStatement | undefined =>
  noteStatementsSchema
    .optional()
    .parse(row?.statements)
    ?.find((one) => one.id === id && one.state.status === "active");

/**
 * Write the next version that `change` gives for an active statement. `null` writes nothing.
 *
 * The locks go in the order of a page write on a claim: the claims first, and then the Notes. So the
 * two, and the seed script, cannot deadlock. The table lock is the one that an update takes. It makes
 * this act wait for `holdFactWrites` before it holds a Note.
 */
async function changeStatement(
  tx: DbTransaction,
  target: StatementTarget,
  change: (now: NoteChange) => Promise<NextParts | null> | NextParts | null,
): Promise<void> {
  const { userId, statementId } = target;
  await tx.execute(sql`lock table ${userFacts} in row exclusive mode`);

  // The claim of a statement never changes, so this read needs no lock on the Note.
  const claimId = activeIn(await readCurrentNote(tx, target), statementId)?.claimId;

  if (claimId !== undefined) {
    await tx
      .select({ id: userFacts.id })
      .from(userFacts)
      .where(and(eq(userFacts.id, claimId), eq(userFacts.userId, userId)))
      .for("update");
  }

  await lockNotes(tx, userId);
  const row = await readCurrentNote(tx, target);
  const statement = activeIn(row, statementId);

  if (!row || !statement) return;
  const at = await readWriteTime(tx, userId);
  const statements = noteStatementsSchema.parse(row.statements);
  const pins = await latestPins(tx, row);
  const next = await change({ statement, statements, pins, subject: row.subject, at });

  if (!next) return;
  const nextStatements = noteStatementsSchema.parse(next.statements ?? statements);

  await writeNoteVersions(
    tx,
    {
      userId,
      writtenAt: at,
      versions: [
        {
          ...noteHeaderSchema.parse(row),
          noteId: row.noteId,
          userId,
          version: row.version + 1,
          statements: nextStatements,
          pinnedStatementIds: livePins(next.pins ?? pins, nextStatements),
          createdAt: at,
        },
      ],
    },
    claimProducer({ pipeline: "memory-page" }),
  );
}

const withState = (
  statements: readonly NoteStatement[],
  id: StatementId,
  state: NoteStatement["state"],
): NoteStatement[] => statements.map((one) => (one.id === id ? { ...one, state } : one));

/**
 * The user gives new words. They are a new statement that the user said, and it supersedes the old
 * one (memory.md section 3.2 rule 3). It takes the pin. Its times are unknown, because the user
 * says it now, not since when.
 */
export async function editNoteStatement(
  tx: DbTransaction,
  {
    text,
    newStatementId,
    ...target
  }: StatementTarget & { text: string; newStatementId: StatementId },
): Promise<void> {
  await changeStatement(tx, target, async ({ statement, statements, pins, at }) => {
    const words = text.trim();

    if (words === statement.text || statements.some(({ id }) => id === newStatementId)) return null;

    if (statement.claimId !== undefined) {
      await closeEditedClaim(tx, { factId: statement.claimId, userId: target.userId });
    }

    const added = noteStatementSchema.parse({
      id: newStatementId,
      text: words,
      mark: "user_said",
      state: { status: "active" },
      citations: [memoryPageEdit("edit", at.toISOString())],
      trueFrom: null,
      trueUntil: null,
    });

    return {
      statements: [
        ...withState(statements, statement.id, { status: "superseded", by: added.id }),
        added,
      ],
      pins: pins.map((id) => (id === statement.id ? added.id : id)),
    };
  });
}

/** End a statement and its claim. `stateAt` says which act of the user ended it. */
async function endStatement(
  tx: DbTransaction,
  target: StatementTarget,
  stateAt: (at: string) => NoteStatement["state"],
): Promise<void> {
  await changeStatement(tx, target, async ({ statement, statements, at }) => {
    if (statement.claimId !== undefined) {
      await rejectClaim(tx, { factId: statement.claimId, userId: target.userId });
    }

    return { statements: withState(statements, statement.id, stateAt(at.toISOString())) };
  });
}

/** "Forget": stop all use of the value. It does not say that the value is false. */
export async function forgetNoteStatement(
  tx: DbTransaction,
  target: StatementTarget,
): Promise<void> {
  await endStatement(tx, target, (at) => ({ status: "retired", reason: FORGOTTEN_REASON, at }));
}

/** "Not true": the Note keeps the rejection, so Alfred does not conclude the value again. */
export async function rejectNoteStatement(
  tx: DbTransaction,
  target: StatementTarget,
): Promise<void> {
  await endStatement(tx, target, (at) => ({
    status: "rejected",
    citation: memoryPageEdit("reject", at),
  }));
}

/**
 * Pin a statement to the front of the user Note, or remove its pin. A pin that does not fit throws,
 * so the push reverts it. The page reads the same room before the act and gives the reason.
 */
export async function setNoteStatementPinned(
  tx: DbTransaction,
  { pinned, ...target }: StatementTarget & { pinned: boolean },
): Promise<void> {
  await changeStatement(tx, target, async ({ statement, statements, pins, subject }) => {
    if (subject !== "user" || pins.includes(statement.id) === pinned) return null;

    if (!pinned) return { pins: pins.filter((id) => id !== statement.id) };
    const room = await userNoteRoom(tx, { userId: target.userId, statements, pins });

    if (room.sizeOf(statement) > room.left) {
      throw new Error("[memory.notes] the pinned statements do not fit in the front");
    }

    return { pins: [...pins, statement.id] };
  });
}
