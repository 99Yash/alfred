import { untrustedText } from "@alfred/ai";
import {
  NOTE_HIT_STATEMENTS,
  NOTE_PAGE_STATEMENTS,
  type FindNotesInput,
  type GetNoteInput,
  type GetNoteResult,
  type IanaTimezone,
  type ListNotesInput,
  type NoteCitationOutput,
  type NoteDetailOutput,
  type NoteMark,
  type NoteOutput,
  type NotePage,
} from "@alfred/contracts";
import { FORGOTTEN_REASON, noteStatementSchema, type NoteStatement } from "@alfred/contracts/notes";
import { formatDay, inZone, type ZoneClock } from "@alfred/assistant/time";
import { db } from "@alfred/db";
import { notes } from "@alfred/db/schemas";
import { and, desc, eq, getTableColumns, isNull, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { RELATIONSHIP_LABEL } from "./claim-notes";

/**
 * The readers of Notes (docs/theory/run-surface.md section 3, memory.md section 6). Each one reads
 * the current version only. A Note is what Alfred concluded or carried, never evidence, so each
 * statement goes out with its mark. Only {@link getNote} gives the citations and the history. No
 * reader gives a statement that the user told Alfred to forget (memory.md section 4.2).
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

/** The statements that pass `condition` on `one.value`, in their order. */
const statementsWhere = (statements: AnyPgColumn, condition: SQL): SQL => sql`(
  select coalesce(jsonb_agg(one.value order by one.ordinality), '[]'::jsonb)
    from jsonb_array_elements(${statements}) with ordinality as one
   where ${condition}
)`;

const IS_ACTIVE = sql`one.value #>> '{state,status}' = 'active'`;

const FORGOTTEN = JSON.stringify({ state: { status: "retired", reason: FORGOTTEN_REASON } });

/**
 * The statements that a reader can give: each active one, and each older one whose text the user did
 * not tell Alfred to forget. The text decides, because a user can say A, then B, then A again. When
 * the user then forgets A, the first A goes too.
 */
const givenStatements = (statements: AnyPgColumn): SQL =>
  statementsWhere(
    statements,
    sql`${IS_ACTIVE} or one.value ->> 'text' not in (
      select gone.value ->> 'text' from jsonb_array_elements(${statements}) as gone
       where gone.value @> ${FORGOTTEN}::jsonb
    )`,
  );

const HOLDS = sql`${IS_ACTIVE}
  and (one.value ->> 'trueUntil' is null or (one.value ->> 'trueUntil')::timestamptz > now())`;

/**
 * The statements that hold, in their order: active, and not past the end. It is the one rule for
 * the list, the search, and the prompt, so a match and the text that a reader sees agree. A
 * statement that starts in the future stays in, and its reader gives the start.
 */
const heldStatements = (statements: AnyPgColumn): SQL => statementsWhere(statements, HOLDS);

/** The statements that a reader selects. They can be a part of a version, or none. */
const readStatementsSchema = z.array(noteStatementSchema);

const isFromUser = ({ mark }: NoteStatement): boolean => mark !== "concluded";

/**
 * The statements in the order that a reader with a limit takes them: the lowest rank first, and in
 * one rank the newest first. A writer adds a statement at the end, so the place gives the age.
 */
const inRank = (
  statements: readonly NoteStatement[],
  rank: (statement: NoteStatement) => number,
): NoteStatement[] => statements.toReversed().toSorted((a, b) => rank(a) - rank(b));

/**
 * An instant in the zone of the user, with the weekday (memory.md section 6.4):
 * `2026-12-28 14:03:07 +05:30 (Monday)`. It is exact to the second, and a script can parse it.
 */
function localInstant(zone: ZoneClock, instant: Date | string): string {
  const { localDate, localTime, utcOffset, weekday } = zone.clock(new Date(instant));

  return `${localDate} ${localTime} ${utcOffset} (${weekday})`;
}

const noteHead = (
  row: NoteRow,
  zone: ZoneClock,
): Omit<NoteOutput, "statements" | "statementsTotal" | "keys"> => ({
  ref: row.noteId,
  source: "notes",
  author: "alfred",
  happenedAt: row.createdAt.toISOString(),
  happenedAtLocal: localInstant(zone, row.createdAt),
  kind: row.subject,
  title: row.title,
  names: row.names,
  matterStatus: row.matterStatus,
});

/** A Note with its first statements. A statement in `matched` comes before each other one. */
function noteOutput(
  row: NoteRow,
  stored: { held: unknown; matched: unknown },
  zone: ZoneClock,
): NoteOutput {
  const held = readStatementsSchema.parse(stored.held);
  const matched = new Set(readStatementsSchema.parse(stored.matched).map(({ id }) => id));
  const rank = (one: NoteStatement) => (matched.has(one.id) ? 0 : 2) + (isFromUser(one) ? 0 : 1);

  return {
    ...noteHead(row, zone),
    keys: row.thingKeys.map((key) => key.key),
    statementsTotal: held.length,
    statements: inRank(held, rank)
      .slice(0, NOTE_HIT_STATEMENTS)
      .map(({ id, text, mark, trueFrom, trueUntil }) => ({
        id,
        text,
        mark: MARKS[mark],
        ...(trueFrom === null ? {} : { trueFrom: localInstant(zone, trueFrom) }),
        ...(trueUntil === null ? {} : { trueUntil: localInstant(zone, trueUntil) }),
      })),
  };
}

/** The current Notes of the user. A Note with no statement to give is not one of them. */
const currentNotesOf = (userId: string): SQL | undefined =>
  and(
    eq(notes.userId, userId),
    isNull(notes.supersededAt),
    sql`${givenStatements(notes.statements)} <> '[]'::jsonb`,
  );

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
    /** The condition on the text of a statement that puts it first in its Note. */
    first: (text: SQL) => SQL;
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
    .select({
      ...getTableColumns(notes),
      held: heldStatements(notes.statements),
      matched: statementsWhere(
        notes.statements,
        sql`${HOLDS} and ${order.first(sql`(one.value ->> 'text')`)}`,
      ),
    })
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
    items: kept.map(({ held, matched, ...row }) =>
      noteOutput(row, { held, matched }, inZone(timezone)),
    ),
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
    first: () => sql`false`,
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

/**
 * One page of a Note in full, with the statements that no longer hold. An id that is not the user's
 * and a Note with no statement to give read the same. The active statements come first. The cursor
 * names the version. A read of an older version could give a statement that the user told Alfred to
 * forget, so a cursor of an older version is unknown.
 */
export async function getNote(
  userId: string,
  timezone: IanaTimezone,
  { ref, cursor }: GetNoteInput,
): Promise<GetNoteResult> {
  const [row] = await db()
    .select({ ...getTableColumns(notes), given: givenStatements(notes.statements) })
    .from(notes)
    .where(and(currentNotesOf(userId), eq(notes.noteId, ref)));

  if (!row) return { status: "not_found" };
  const [version, offset] = cursor?.split(".") ?? [row.id, "0"];
  const start = Number(offset);

  const statements = inRank(readStatementsSchema.parse(row.given), ({ state }) =>
    state.status === "active" ? 0 : 1,
  );

  if (version !== row.id || start >= statements.length) {
    return {
      status: "unknown_cursor",
      message:
        "The cursor is not from this Note, or the Note changed after the previous page. Omit the cursor to read the first page again.",
    };
  }

  const end = start + NOTE_PAGE_STATEMENTS;
  const givenIds = new Set(statements.map(({ id }) => id));
  const zone = inZone(timezone);
  const instantOrNull = (at: string | null) => (at === null ? null : localInstant(zone, at));

  const note: NoteDetailOutput = {
    ...noteHead(row, zone),
    keys: row.thingKeys,
    thingKind: row.thingKind,
    matterOrigin: row.matterOrigin,
    matterWords: row.matterWords,
    statementsTotal: statements.length,
    statements: statements
      .slice(start, end)
      .map(({ id, text, mark, state, trueFrom, trueUntil, citations, link }) => ({
        id,
        text,
        mark: MARKS[mark],
        status: state.status,
        ...(state.status === "superseded" && givenIds.has(state.by)
          ? { supersededBy: state.by }
          : {}),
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

  return {
    status: "found",
    note,
    next: end < statements.length ? `${row.id}.${end}` : null,
  };
}

/**
 * The two dictionaries of a search. `english` matches the forms of a word, and it drops the stop
 * words. `simple` keeps each word as it is, so the name "Will" matches. It reads the names only,
 * because a statement is full of stop words. The English rank sorts first, so a match on a stop
 * word only comes last.
 */
const DICTIONARIES = ["english", "simple"] as const;

/** The last label of a domain, such as `.in`, in a Postgres regular expression. */
const LAST_LABEL = String.raw`\.[\w-]+(?![\w-]|\.\w)`;

/**
 * The part of the text that a dictionary does not split into words. The last label of an address is
 * never a word: ".app" is not "app". `simple` adds only stop words, such as the label "in", so it
 * drops the full domain of an address, and the last label of each other text.
 */
const NOT_SPLIT = {
  english: String.raw`(?<=@\S*)${LAST_LABEL}`,
  simple: String.raw`@\S*|${LAST_LABEL}`,
} as const satisfies Record<(typeof DICTIONARIES)[number], string>;

/**
 * The words of a text. Postgres reads an address as one word, so the text also goes in with the
 * address split at `@`, and split at each mark: "priya@acme.com", "acme.com", "acme", and "priya"
 * match.
 */
const wordsOf = (dictionary: (typeof DICTIONARIES)[number], text: SQL): SQL =>
  sql`to_tsvector(${sql.raw(`'${dictionary}'`)}, ${text} || ' ' || translate(${text}, '@', ' ') || ' ' || translate(regexp_replace(${text}, ${NOT_SPLIT[dictionary]}, ' ', 'g'), '@._+/-', '      '))`;

/**
 * The text of a statement without the fixed words of a relationship, because they are the same for
 * each person.
 */
const searchedText = (text: SQL): SQL =>
  sql`replace(replace(${text}, ${RELATIONSHIP_LABEL}, ''), ', since ', ', ')`;

/**
 * The words of a Note that a dictionary reads: all of them for `english`, and the names for
 * `simple`. The title of a thing is a name. The title of a different subject is a phrase.
 */
function noteWords(dictionary: (typeof DICTIONARIES)[number], note: SearchedColumns): SQL {
  const names = sql`(select string_agg(name, ' ') from jsonb_array_elements_text(${note.names}) as name),
    (select string_agg(one.value ->> 'key', ' ') from jsonb_array_elements(${note.thingKeys}) as one)`;

  if (dictionary === "simple") {
    return wordsOf(
      dictionary,
      sql`concat_ws(' ', case when ${note.subject} = 'thing' then ${note.title} end, ${names})`,
    );
  }

  const head = sql`concat_ws(' ', ${note.title}, ${note.matterWords}, ${names})`;

  const body = sql`coalesce((select ${searchedText(sql`string_agg(said.value ->> 'text', ' ')`)}
    from jsonb_array_elements(${heldStatements(note.statements)}) as said), '')`;

  return sql`(setweight(${wordsOf(dictionary, head)}, 'A') || ${wordsOf(dictionary, body)})`;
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
    first: (text) =>
      sql`coalesce(${wordsOf("english", searchedText(text))} @@ ${anyWordOf("english", query)}, false)`,
  });
}

/**
 * The most characters of the statement lines in the prompt, about 3,000 tokens (owner, 2026-12-30;
 * memory.md section 6.1). It is an estimate to review with use.
 */
const USER_NOTE_MAX_CHARS = 12_000;

/**
 * The front of the user Note: the lines that fit in the prompt, in the order of the Note. What the
 * user said or confirmed goes in first, and then the newest. A line that does not fit does not stop
 * a shorter one after it. The Note keeps each statement that stays out.
 */
function frontOf(held: readonly NoteStatement[], lineOf: (statement: NoteStatement) => string) {
  const lines = new Map<NoteStatement["id"], string>();
  let room = USER_NOTE_MAX_CHARS;

  for (const one of inRank(held, (statement) => (isFromUser(statement) ? 0 : 1))) {
    const line = lineOf(one);

    if (line.length > room) continue;
    room -= line.length;
    lines.set(one.id, line);
  }

  return {
    lines: held.flatMap(({ id }) => lines.get(id) ?? []),
    hidden: held.filter(({ id }) => !lines.has(id)),
  };
}

/**
 * The user Note as a prompt block, or an empty string when no statement holds now. The caller pins
 * it with the prompt. The mark and the dates are outside the element, so the words of a statement
 * cannot give them. The words go in an element: the row does not prove that the user typed them
 * (docs/theory/untrusted-text.md section 4), so the prompt also needs `UNTRUSTED_TEXT_RULE`. The
 * days are in the zone of the user. The block names no tool, because a run can lack it. When the
 * Note is too large, the last line counts the statements that are not shown.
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

  const lineOf = (one: NoteStatement): string => {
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
  };

  const held = readStatementsSchema.parse(row?.held ?? []);
  const { lines, hidden } = frontOf(held, lineOf);

  return held.length === 0
    ? ""
    : [
        "The user Note: what Alfred knows about the user that no connected service owns. The mark before each statement says who stands behind it. `unconfirmed` is a conclusion of Alfred, so it is weak evidence. When the user says something different, the user is right.",
        ...lines,
        ...(hidden.length === 0
          ? []
          : [
              `This is part of the user Note. Current statements that are not shown: ${hidden.length}. The user said or confirmed ${hidden.filter(isFromUser).length} of them. Do not conclude that something is unknown because it is absent here.`,
            ]),
      ].join("\n");
}
