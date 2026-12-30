import { untrustedText } from "@alfred/ai";
import type {
  FindNotesInput,
  IanaTimezone,
  ListNotesInput,
  NoteCitationOutput,
  NoteDetailOutput,
  NoteMark,
  NoteOutput,
  NotePage,
} from "@alfred/contracts";
import {
  noteStatementSchema,
  noteStatementsSchema,
  type NoteStatement,
} from "@alfred/contracts/notes";
import { formatDay, inZone, type ZoneClock } from "@alfred/assistant/time";
import { db } from "@alfred/db";
import { notes } from "@alfred/db/schemas";
import { and, desc, eq, getTableColumns, isNull, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";

/**
 * The readers of Notes (docs/theory/run-surface.md section 3, memory.md section 6). Each one reads
 * the current version only. A Note is what Alfred concluded or carried, never evidence, so each
 * statement goes out with its mark. Only {@link getNote} gives the citations and the history.
 */

type NoteRow = typeof notes.$inferSelect;

/** The mark in the words that the model reads (memory.md section 3.2). */
const MARKS = {
  user_said: "said_by_user",
  concluded: "unconfirmed",
  confirmed: "confirmed_by_user",
} as const satisfies Record<NoteStatement["mark"], NoteMark>;

/** The columns that a search reads, on `notes` or on an alias of it. */
type SearchedColumns = Record<
  "subject" | "title" | "names" | "thingKeys" | "matterWords" | "statements",
  AnyPgColumn
>;

/**
 * The statements that hold, in their order: active, and not past the end. It is the one rule for
 * the list, the search, and the prompt, so a match and the text that a reader sees agree. A
 * statement that starts in the future stays in, and its reader gives the start.
 */
const heldStatements = (statements: AnyPgColumn): SQL => sql`(
  select coalesce(jsonb_agg(one.value order by one.ordinality), '[]'::jsonb)
    from jsonb_array_elements(${statements}) with ordinality as one
   where one.value #>> '{state,status}' = 'active'
     and (one.value ->> 'trueUntil' is null or (one.value ->> 'trueUntil')::timestamptz > now())
)`;

const heldStatementsSchema = z.array(noteStatementSchema);

/**
 * An instant in the zone of the user, with the weekday (memory.md section 6.4):
 * `2026-12-28 14:03:07 +05:30 (Monday)`. It is exact to the second, and a script can parse it.
 */
function localInstant(zone: ZoneClock, instant: Date | string): string {
  const { localDate, localTime, utcOffset, weekday } = zone.clock(new Date(instant));

  return `${localDate} ${localTime} ${utcOffset} (${weekday})`;
}

const noteHead = (row: NoteRow, zone: ZoneClock): Omit<NoteOutput, "statements" | "keys"> => ({
  ref: row.noteId,
  source: "notes",
  author: "alfred",
  happenedAt: localInstant(zone, row.createdAt),
  kind: row.subject,
  title: row.title,
  names: row.names,
  matterStatus: row.matterStatus,
});

const noteOutput = (row: NoteRow, held: unknown, zone: ZoneClock): NoteOutput => ({
  ...noteHead(row, zone),
  keys: row.thingKeys.map((key) => key.key),
  statements: heldStatementsSchema.parse(held).map(({ text, mark, trueFrom, trueUntil }) => ({
    text,
    mark: MARKS[mark],
    ...(trueFrom === null ? {} : { trueFrom: localInstant(zone, trueFrom) }),
    ...(trueUntil === null ? {} : { trueUntil: localInstant(zone, trueUntil) }),
  })),
});

const currentNotesOf = (userId: string): SQL | undefined =>
  and(eq(notes.userId, userId), isNull(notes.supersededAt));

const noteCursor = alias(notes, "note_cursor");

/**
 * One page of the current Notes that pass `filter`, in the order of `ranks`, then the last changed
 * first. The cursor is the id of the last version on the page before. Postgres reads the sort
 * values of that row, so the compare is exact. A version never changes, so its place in a list stays
 * when a later edit replaces it. In a search, a statement can reach its end between two pages. Then
 * the place can move, or the row can stop matching, and the cursor reads as unknown.
 */
async function readNotePage(
  userId: string,
  timezone: IanaTimezone,
  { limit, cursor }: Pick<ListNotesInput, "limit" | "cursor">,
  order: {
    filter: (note: typeof notes | typeof noteCursor) => SQL | undefined;
    ranks: (note: SearchedColumns) => SQL[];
  },
): Promise<NotePage> {
  const cursorRow = and(
    eq(noteCursor.id, cursor ?? ""),
    eq(noteCursor.userId, userId),
    order.filter(noteCursor),
  );

  if (cursor !== undefined) {
    const known = await db().select({ id: noteCursor.id }).from(noteCursor).where(cursorRow);

    // With no row the compare below gives no Notes, and that looks like the last page.
    if (known.length === 0) {
      return {
        status: "unknown_cursor",
        message:
          "The cursor is not from this read, or its Note no longer matches. Send the next value of the previous page with the same other fields, or omit it to read the first page.",
      };
    }
  }

  const place = (note: typeof notes | typeof noteCursor): SQL =>
    sql.join([...order.ranks(note), note.createdAt, note.id], sql`, `);

  const rows = await db()
    .select({ ...getTableColumns(notes), held: heldStatements(notes.statements) })
    .from(notes)
    .where(
      and(
        currentNotesOf(userId),
        order.filter(notes),
        cursor === undefined
          ? undefined
          : sql`(${place(notes)}) < (select ${place(noteCursor)} from ${notes} as "note_cursor" where ${cursorRow})`,
      ),
    )
    .orderBy(...order.ranks(notes).map((rank) => desc(rank)), desc(notes.createdAt), desc(notes.id))
    .limit(limit + 1);

  const kept = rows.slice(0, limit);

  return {
    status: "listed",
    items: kept.map(({ held, ...row }) => noteOutput(row, held, inZone(timezone))),
    next: rows.length > limit ? (kept.at(-1)?.id ?? null) : null,
  };
}

/** The current Notes, the last changed first. */
export async function listNotes(
  userId: string,
  timezone: IanaTimezone,
  { kind, matterStatus, ...page }: ListNotesInput,
): Promise<NotePage> {
  return readNotePage(userId, timezone, page, {
    filter: (note) =>
      and(
        kind ? eq(note.subject, kind) : undefined,
        matterStatus ? eq(note.matterStatus, matterStatus) : undefined,
      ),
    ranks: () => [],
  });
}

/** A citation or an act. A `user_edit` has no id, because the edit has no row of its own. */
function citationOutput(
  citation:
    | NoteStatement["citations"][number]
    | Extract<NoteStatement["state"], { status: "rejected" }>["citation"],
  zone: ZoneClock,
): NoteCitationOutput {
  if (citation.kind !== "user_edit") return citation;
  const { kind, action, at } = citation;

  return { kind, action, at: localInstant(zone, at) };
}

/** One Note in full, with the statements that no longer hold. Null for an id that is not the user's. */
export async function getNote(
  userId: string,
  timezone: IanaTimezone,
  noteId: string,
): Promise<NoteDetailOutput | null> {
  const [row] = await db()
    .select()
    .from(notes)
    .where(and(currentNotesOf(userId), eq(notes.noteId, noteId)));

  if (!row) return null;
  const zone = inZone(timezone);
  const instantOrNull = (at: string | null) => (at === null ? null : localInstant(zone, at));

  return {
    ...noteHead(row, zone),
    keys: row.thingKeys,
    thingKind: row.thingKind,
    matterOrigin: row.matterOrigin,
    matterWords: row.matterWords,
    statements: noteStatementsSchema
      .parse(row.statements)
      .map(({ id, text, mark, state, trueFrom, trueUntil, citations, link }) => ({
        id,
        text,
        mark: MARKS[mark],
        status: state.status,
        ...(state.status === "superseded" ? { supersededBy: state.by } : {}),
        ...(state.status === "retired"
          ? { retired: { reason: state.reason, at: localInstant(zone, state.at) } }
          : {}),
        ...(state.status === "rejected" ? { rejection: citationOutput(state.citation, zone) } : {}),
        trueFrom: instantOrNull(trueFrom),
        trueUntil: instantOrNull(trueUntil),
        citations: citations.map((citation) => citationOutput(citation, zone)),
        ...(link ? { link } : {}),
      })),
  };
}

/**
 * The two dictionaries of a search. `english` matches the forms of a word, and it drops the stop
 * words. `simple` keeps each word as it is, so the name "Will" matches. It reads the names only:
 * each relationship statement holds "to the user", so a stop word would match every person. The
 * English rank sorts first, so a match on a stop word only comes last.
 */
const DICTIONARIES = ["english", "simple"] as const;

/**
 * The words of a Note that a dictionary reads: all of them for `english`, and the names for
 * `simple`. The title of a thing is a name. The title of a different subject is a phrase. Postgres
 * reads an address as one word, so the text also goes in with the address split at `@`, and split at
 * each mark: "priya@acme.com", "acme.com", and "priya" match.
 */
function noteWords(dictionary: (typeof DICTIONARIES)[number], note: SearchedColumns): SQL {
  const vector = (text: SQL) =>
    sql`to_tsvector(${sql.raw(`'${dictionary}'`)}, ${text} || ' ' || translate(${text}, '@', ' ') || ' ' || translate(${text}, '@._+/-', '      '))`;

  const names = sql`(select string_agg(name, ' ') from jsonb_array_elements_text(${note.names}) as name),
    (select string_agg(one.value ->> 'key', ' ') from jsonb_array_elements(${note.thingKeys}) as one)`;

  if (dictionary === "simple") {
    return vector(
      sql`concat_ws(' ', case when ${note.subject} = 'thing' then ${note.title} end, ${names})`,
    );
  }

  const head = sql`concat_ws(' ', ${note.title}, ${note.matterWords}, ${names})`;

  const body = sql`coalesce((select string_agg(said.value ->> 'text', ' ')
    from jsonb_array_elements(${heldStatements(note.statements)}) as said), '')`;

  return sql`(setweight(${vector(head)}, 'A') || ${vector(body)})`;
}

/** The query, where any word can match. With no word it is null, and null matches no row. */
const anyWordOf = (dictionary: (typeof DICTIONARIES)[number], query: string): SQL => sql`(
  select string_agg(quote_literal(lexeme), ' | ')::tsquery
    from unnest(to_tsvector(${sql.raw(`'${dictionary}'`)}, ${query}))
)`;

/**
 * The Notes that share a word with the query, the best match first. It reads the title, the names,
 * the keys, the user's words for a matter, and the statements that hold. A Note exists only when
 * Alfred has something to say, so the count is small and the search needs no index.
 */
export async function findNotes(
  userId: string,
  timezone: IanaTimezone,
  { query, ...page }: FindNotesInput,
): Promise<NotePage> {
  return readNotePage(userId, timezone, page, {
    filter: (note) =>
      sql`(${sql.join(
        DICTIONARIES.map((one) => sql`${noteWords(one, note)} @@ ${anyWordOf(one, query)}`),
        sql` or `,
      )})`,
    ranks: (note) =>
      DICTIONARIES.map(
        (one) => sql`coalesce(ts_rank(${noteWords(one, note)}, ${anyWordOf(one, query)}), 0)`,
      ),
  });
}

/**
 * The user Note as a prompt block, or an empty string when no statement holds now. The caller pins
 * it with the prompt. The mark and the dates are outside the element, so the words of a statement
 * cannot give them. The words go in an element: the row does not prove that the user typed them
 * (docs/theory/untrusted-text.md section 4), so the prompt also needs `UNTRUSTED_TEXT_RULE`. The
 * days are in the zone of the user. The block names no tool, because a run can lack it.
 */
export async function readUserNoteGrounding(
  userId: string,
  timezone: IanaTimezone,
): Promise<string> {
  const [row] = await db()
    .select({ held: heldStatements(notes.statements) })
    .from(notes)
    .where(and(currentNotesOf(userId), eq(notes.subject, "user")));

  const now = new Date();
  const day = (instant: string) => formatDay(inZone(timezone).day(new Date(instant)), "long");

  const lines = heldStatementsSchema.parse(row?.held ?? []).map((one) => {
    const facts = [
      MARKS[one.mark],
      ...(one.trueFrom === null
        ? []
        : [
            `${new Date(one.trueFrom) > now ? "not true yet, starts" : "true from"} ${day(one.trueFrom)}`,
          ]),
      ...(one.trueUntil === null ? [] : [`true until ${day(one.trueUntil)}`]),
    ];

    return `- (${facts.join("; ")}) ${untrustedText({ source: "model", field: "note statement" }, one.text)}`;
  });

  return lines.length === 0
    ? ""
    : [
        "The user Note: what Alfred knows about the user that no connected service owns. The mark before each statement says who stands behind it. `unconfirmed` is a conclusion of Alfred, so it is weak evidence. When the user says something different, the user is right.",
        ...lines,
      ].join("\n");
}
