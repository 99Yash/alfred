import type { ClaimProducer } from "@alfred/contracts";
import {
  pinnedStatementIdsSchema,
  type NoteStatement,
  type StatementId,
} from "@alfred/contracts/notes";
import { rowsFromExecute, type DbRoot, type DbTransaction } from "@alfred/db";
import { notes, type NewNote, type Note } from "@alfred/db/schemas";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";

/**
 * What each writer of a Note shares: the lock, the time of a version, the pins, and the write. A
 * writer holds the lock, reads the current version, and writes the next one in one transaction.
 */

/** The next version of each Note that one write changes. */
export interface NoteVersions {
  userId: string;
  writtenAt: Date;
  versions: Omit<NewNote, "producer">[];
}

/** The pins of a version. A null list comes from a writer that did not know the pins. */
const readPins = (stored: unknown): StatementId[] =>
  pinnedStatementIdsSchema.nullable().parse(stored ?? null) ?? [];

/**
 * The pins that the next version of a Note starts from. Only the user Note has pins. A writer that
 * did not know the pins stored null, so the last version with a list has them.
 */
export async function latestPins(
  exec: DbRoot | DbTransaction,
  { userId, noteId, subject }: Pick<Note, "userId" | "noteId" | "subject">,
): Promise<StatementId[]> {
  if (subject !== "user") return [];

  const [row] = await exec
    .select({ pins: notes.pinnedStatementIds })
    .from(notes)
    .where(
      and(eq(notes.userId, userId), eq(notes.noteId, noteId), isNotNull(notes.pinnedStatementIds)),
    )
    .orderBy(desc(notes.version))
    .limit(1);

  return readPins(row?.pins);
}

/** A statement that ended loses its pin. A successor that a user edit made takes it first. */
export const livePins = (
  pins: readonly StatementId[],
  statements: readonly NoteStatement[],
): StatementId[] => {
  const active = new Set(
    statements.filter(({ state }) => state.status === "active").map(({ id }) => id),
  );

  return pins.filter((id) => active.has(id));
};

/**
 * The time of the versions of one write: the latest of the database clock, the clock of this process,
 * and the times of the current Notes. The clocks can differ. A cited row has a time of the first
 * one, and an edit has a time of the second one, so neither looks newer than the Note. The third
 * time keeps a next version from an earlier time than the version that it replaces.
 */
export async function readWriteTime(tx: DbTransaction, userId: string): Promise<Date> {
  const result = await tx.execute(sql`
    select greatest(
      clock_timestamp(),
      ${new Date().toISOString()}::timestamptz,
      (
        select max(${notes.createdAt}) from ${notes}
        where ${notes.userId} = ${userId} and ${notes.supersededAt} is null
      )
    ) as "at"
  `);

  const [row] = rowsFromExecute(result, z.object({ at: z.coerce.date() }));

  if (!row) throw new Error("the database gave no time");

  return row.at;
}

/** Hold the Notes of one user until `tx` ends, so two writers never plan from the same version. */
export async function lockNotes(tx: DbTransaction, userId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`claim-notes:${userId}`}, 0))`,
  );
}

/** Write the next version of each Note, in the transaction that holds {@link lockNotes}. */
export async function writeNoteVersions(
  tx: DbTransaction,
  { userId, writtenAt, versions }: NoteVersions,
  producer: ClaimProducer,
): Promise<void> {
  if (versions.length === 0) return;

  await tx
    .update(notes)
    .set({ supersededAt: writtenAt })
    .where(
      and(
        eq(notes.userId, userId),
        isNull(notes.supersededAt),
        inArray(
          notes.noteId,
          versions.map((version) => version.noteId),
        ),
      ),
    );

  await tx.insert(notes).values(versions.map((version) => ({ ...version, producer })));
}
