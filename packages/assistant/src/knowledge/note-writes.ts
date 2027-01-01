import { memoryPageEdit, wordsKey } from "@alfred/contracts";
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
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { proposalsWithWords } from "./claim-notes";
import { claimProducer, closeEditedClaim, joinFactWrites, rejectClaim } from "./facts";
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
  note: Note;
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

const activeIn = (
  statements: readonly NoteStatement[],
  id: StatementId,
): NoteStatement | undefined =>
  statements.find((one) => one.id === id && one.state.status === "active");

/**
 * The active statements with the words of `statement`, and that one too. The user can edit B to the
 * words of A, so two statements can say the same thing.
 */
const sameWords = (
  statements: readonly NoteStatement[],
  { text }: Pick<NoteStatement, "text">,
): NoteStatement[] => {
  const key = wordsKey(text);

  return statements.filter((one) => one.state.status === "active" && wordsKey(one.text) === key);
};

/**
 * Lock each claim that an act on this statement can end: the claims of the statements with its words,
 * and the proposals. Each act takes the same locks, in one order.
 */
async function lockClaims(tx: DbTransaction, target: StatementTarget): Promise<void> {
  const row = await readCurrentNote(tx, target);
  const statements = noteStatementsSchema.optional().parse(row?.statements) ?? [];
  const statement = activeIn(statements, target.statementId);

  if (!statement) return;
  const claimIds = sameWords(statements, statement).flatMap(({ claimId }) => claimId ?? []);

  await tx
    .select({ id: userFacts.id })
    .from(userFacts)
    .where(
      and(
        eq(userFacts.userId, target.userId),
        or(inArray(userFacts.id, claimIds), eq(userFacts.status, "proposed")),
      ),
    )
    .orderBy(asc(userFacts.id))
    .for("update");
}

/**
 * Write the next version that `change` gives for an active statement. `null` writes nothing.
 *
 * The locks go in the order of a page write on a claim: the claims first, and then the Notes. So the
 * two, and the seed script, cannot deadlock. A claim that a different writer added during the wait for
 * the Notes has no lock from here. That is safe: only a page write changes a claim that exists, and
 * one push at a time runs for a user.
 */
async function changeStatement(
  tx: DbTransaction,
  target: StatementTarget,
  change: (now: NoteChange) => Promise<NextParts | null> | NextParts | null,
): Promise<void> {
  const { userId, statementId } = target;
  await joinFactWrites(tx);
  await lockClaims(tx, target);
  await lockNotes(tx, userId);
  const row = await readCurrentNote(tx, target);

  if (!row) return;
  const statements = noteStatementsSchema.parse(row.statements);
  const statement = activeIn(statements, statementId);

  if (!statement) return;
  const at = await readWriteTime(tx, userId);
  const pins = await latestPins(tx, row);
  const next = await change({ statement, statements, pins, note: row, at });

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
  ended: readonly NoteStatement[],
  state: NoteStatement["state"],
): NoteStatement[] => {
  const ids = new Set(ended.map(({ id }) => id));

  return statements.map((one) => (ids.has(one.id) ? { ...one, state } : one));
};

/** The proposals of the same subject with the words of `statement`. */
async function rejectProposals(
  tx: DbTransaction,
  { userId, note, statement }: { userId: string; note: Note; statement: NoteStatement },
): Promise<void> {
  for (const factId of await proposalsWithWords(tx, note, statement.text)) {
    await rejectClaim(tx, { factId, userId });
  }
}

/**
 * The user gives new words. They are a new statement that the user said, and it supersedes each
 * statement with the old words (memory.md sections 3.2 rule 3 and 4.2). It takes the pin. Its times are unknown, because the user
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
  await changeStatement(tx, target, async ({ statement, statements, pins, note, at }) => {
    const words = text.trim();

    if (words === statement.text || statements.some(({ id }) => id === newStatementId)) return null;

    const old = sameWords(statements, statement);

    for (const factId of old.flatMap(({ claimId }) => claimId ?? [])) {
      await closeEditedClaim(tx, { factId, userId: target.userId });
    }

    await rejectProposals(tx, { userId: target.userId, note, statement });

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
      statements: [...withState(statements, old, { status: "superseded", by: added.id }), added],
      // A pin of an old statement goes to the new one, and two of them become one.
      pins: [...new Set(pins.map((id) => (old.some((one) => one.id === id) ? added.id : id)))],
    };
  });
}

/**
 * End a statement and its claim. `stateAt` says which act of the user ended it. The act is about the
 * value, so it also ends each other active statement with the same words, and each proposal with them.
 * Else the next prompt still has the value (memory.md section 4.2).
 */
async function endStatement(
  tx: DbTransaction,
  target: StatementTarget,
  stateAt: (at: string) => NoteStatement["state"],
): Promise<void> {
  await changeStatement(tx, target, async ({ statement, statements, note, at }) => {
    const ended = sameWords(statements, statement);

    for (const factId of ended.flatMap(({ claimId }) => claimId ?? [])) {
      await rejectClaim(tx, { factId, userId: target.userId });
    }

    await rejectProposals(tx, { userId: target.userId, note, statement });

    return { statements: withState(statements, ended, stateAt(at.toISOString())) };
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
  await changeStatement(tx, target, async ({ statement, statements, pins, note }) => {
    if (note.subject !== "user" || pins.includes(statement.id) === pinned) return null;

    if (!pinned) return { pins: pins.filter((id) => id !== statement.id) };
    const room = await userNoteRoom(tx, { userId: target.userId, statements, pins });

    if (room.sizeOf(statement) > room.left) {
      throw new Error("[memory.notes] the pinned statements do not fit in the front");
    }

    return { pins: [...pins, statement.id] };
  });
}
