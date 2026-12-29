import { untrustedText } from "@alfred/ai";
import type {
  FindNotesInput,
  ListNotesInput,
  NoteDetailOutput,
  NoteMark,
  NoteOutput,
} from "@alfred/contracts";
import { noteStatementsSchema, type NoteStatement } from "@alfred/contracts/notes";
import { db } from "@alfred/db";
import { notes } from "@alfred/db/schemas";
import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";

/**
 * The readers of Notes (docs/theory/run-surface.md section 3, memory.md section 6). Each one reads
 * the current version only. A Note is what Alfred concluded or carried, never evidence, so each
 * statement goes out with its mark and its citations.
 */

type NoteRow = typeof notes.$inferSelect;

/** The mark in the words that the model reads (memory.md section 3.2). */
const MARKS = {
  user_said: "said_by_user",
  concluded: "unconfirmed",
  confirmed: "confirmed_by_user",
} as const satisfies Record<NoteStatement["mark"], NoteMark>;

function noteHead(row: NoteRow): Omit<NoteOutput, "statements"> {
  return {
    ref: row.noteId,
    source: "notes",
    author: "alfred",
    happenedAt: row.createdAt.toISOString(),
    kind: row.subject,
    title: row.title,
    names: row.names,
    keys: row.thingKeys.map((key) => key.key),
    matterStatus: row.matterStatus,
  };
}

const noteOutput = (row: NoteRow): NoteOutput => ({
  ...noteHead(row),
  statements: noteStatementsSchema
    .parse(row.statements)
    .filter((one) => one.state.status === "active")
    .map(({ text, mark }) => ({ text, mark: MARKS[mark] })),
});

const currentNotesOf = (userId: string): SQL | undefined =>
  and(eq(notes.userId, userId), isNull(notes.supersededAt));

/** The current Notes, the last changed first. */
export async function listNotes(
  userId: string,
  { kind, matterStatus, limit }: ListNotesInput,
): Promise<NoteOutput[]> {
  const rows = await db()
    .select()
    .from(notes)
    .where(
      and(
        currentNotesOf(userId),
        kind ? eq(notes.subject, kind) : undefined,
        matterStatus ? eq(notes.matterStatus, matterStatus) : undefined,
      ),
    )
    .orderBy(desc(notes.createdAt), desc(notes.id))
    .limit(limit);

  return rows.map(noteOutput);
}

/** One Note in full, with the statements that no longer hold. Null for an id that is not the user's. */
export async function getNote(userId: string, noteId: string): Promise<NoteDetailOutput | null> {
  const [row] = await db()
    .select()
    .from(notes)
    .where(and(currentNotesOf(userId), eq(notes.noteId, noteId)));

  if (!row) return null;

  return {
    ...noteHead(row),
    matterWords: row.matterWords,
    statements: noteStatementsSchema
      .parse(row.statements)
      .map(({ id, text, mark, state, trueFrom, trueUntil, citations }) => ({
        id,
        text,
        mark: MARKS[mark],
        status: state.status,
        ...(state.status === "superseded" ? { supersededBy: state.by } : {}),
        trueFrom,
        trueUntil,
        citations: citations.map((citation) =>
          citation.kind === "user_edit" ? { kind: citation.kind, at: citation.at } : citation,
        ),
      })),
  };
}

/**
 * The Notes that share a word with the query, the best match first. It reads the title, the names,
 * the keys, the user's words for a matter, and the statements that hold. A Note exists only when
 * Alfred has something to say, so the count is small and the search needs no index.
 */
export async function findNotes(
  userId: string,
  { query, limit }: FindNotesInput,
): Promise<NoteOutput[]> {
  const words = sql`(
    setweight(to_tsvector('english', ${notes.title}), 'A') ||
    setweight(to_tsvector('english', ${notes.names}), 'A') ||
    setweight(to_tsvector('english', jsonb_path_query_array(${notes.thingKeys}, '$[*].key')), 'A') ||
    setweight(to_tsvector('english', coalesce(${notes.matterWords}, '')), 'A') ||
    to_tsvector('english', jsonb_path_query_array(${notes.statements}, '$[*] ? (@.state.status == "active").text'))
  )`;

  // Any word can match. A query with no search word gives null, and null matches no row.
  const anyWord = sql`(
    select string_agg(quote_literal(lexeme), ' | ')::tsquery
      from unnest(to_tsvector('english', ${query}))
  )`;

  const rows = await db()
    .select()
    .from(notes)
    .where(and(currentNotesOf(userId), sql`${words} @@ ${anyWord}`))
    .orderBy(sql`ts_rank(${words}, ${anyWord}) desc`, desc(notes.createdAt), desc(notes.id))
    .limit(limit);

  return rows.map(noteOutput);
}

const day = (instant: string): string => instant.slice(0, 10);

/**
 * The user Note as a prompt block, or an empty string when no statement holds now. The caller pins
 * it with the prompt. The mark is outside the element, so the words of a statement cannot give a
 * mark. The words go in an element: the row does not prove that the user typed them
 * (docs/theory/untrusted-text.md section 4).
 */
export async function readUserNoteGrounding(userId: string): Promise<string> {
  const [row] = await db()
    .select({ statements: notes.statements })
    .from(notes)
    .where(and(currentNotesOf(userId), eq(notes.subject, "user")));

  if (!row) return "";
  const now = new Date();

  const lines = noteStatementsSchema.parse(row.statements).flatMap((one) => {
    if (one.state.status !== "active") return [];

    if (one.trueUntil !== null && new Date(one.trueUntil) <= now) return [];

    const facts = [
      MARKS[one.mark],
      ...(one.trueFrom === null ? [] : [`true from ${day(one.trueFrom)}`]),
      ...(one.trueUntil === null ? [] : [`true until ${day(one.trueUntil)}`]),
    ];

    return `- (${facts.join("; ")}) ${untrustedText({ source: "model", field: "note statement" }, one.text)}`;
  });

  return lines.length === 0
    ? ""
    : [
        "The user Note: what Alfred knows about the user that no connected service owns. The mark before each statement says who stands behind it. `unconfirmed` is a conclusion of Alfred, so it is weak evidence. When the user says something different, the user is right. alfred.notes.list reads the Notes about people, things, and matters.",
        ...lines,
      ].join("\n");
}
