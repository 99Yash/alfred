import { untrustedText } from "@alfred/ai";
import {
  BACKGROUND_SETTING_KEY,
  BACKGROUND_TEXT_MAX,
  formatNoteCursor,
  isNonBlankString,
  MODEL_RESULT_MAX_BYTES,
  parseNoteCursor,
  sanitizeErrorMessage,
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
import {
  FORGOTTEN_REASON,
  noteStatementSchema,
  type NoteStatement,
  type StatementId,
} from "@alfred/contracts/notes";
import { settings, type UserSettings } from "@alfred/assistant/settings";
import { formatDay, inZone, type ZoneClock } from "@alfred/assistant/time";
import type { UserNoteGrounding } from "@alfred/assistant/tool-runtime/history-reads";
import { db, type DbTransaction } from "@alfred/db";
import { notes, userFacts, type Note } from "@alfred/db/schemas";
import { logger } from "@alfred/logging";
import { and, desc, eq, getTableColumns, isNull, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { RELATIONSHIP_LABEL } from "./claim-notes";
import { SETTING_CLAIM_KEYS } from "./claim-settings";
import { readStatedPlace } from "./location";
import { latestPins } from "./note-versions";

/**
 * The readers of Notes (docs/theory/run-surface.md section 3, memory.md section 6). Each one reads
 * the current version only. A Note is what Alfred concluded or carried, never evidence, so each
 * statement goes out with its mark. Only {@link getNote} gives the citations and the history. No
 * reader gives a statement that the user told Alfred to forget (memory.md section 4.2).
 */

/** The mark in the words that the model reads (memory.md section 3.2). */
const MARKS = {
  user_said: "said_by_user",
  concluded: "unconfirmed",
  confirmed: "confirmed_by_user",
} as const satisfies Record<NoteStatement["mark"], NoteMark>;

/** The marks that the user stands behind. The record is complete, so a new mark must choose. */
const FROM_USER = {
  user_said: true,
  concluded: false,
  confirmed: true,
} as const satisfies Record<NoteStatement["mark"], boolean>;

/** The most statements of one Note in a list or a search. The full read gives the rest. */
const NOTE_HIT_STATEMENTS = 8;

/** The most statements on one page of a full read. */
const NOTE_PAGE_STATEMENTS = 50;

/**
 * The most JSON bytes on one page of Notes, or of a full read. The size rule for the model cuts a larger result
 * in its list, and `next` then skips what it cut. The rest of the 64 KiB is for the
 * cursor and for the fields that a script puts around the page.
 */
const NOTE_PAGE_MAX_BYTES = MODEL_RESULT_MAX_BYTES - 8 * 1024;

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** The first items that fit on a page beside `rest`. One always goes in, so a page moves the cursor. */
function fitPage<T>(items: readonly T[], rest: unknown): T[] {
  let room = NOTE_PAGE_MAX_BYTES - jsonBytes(rest);

  const end = items.findIndex((item, index) => {
    room -= jsonBytes(item);

    return room < 0 && index > 0;
  });

  return items.slice(0, end === -1 ? items.length : end);
}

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

/**
 * Settings holds the value of these claims, so no reader gives their statement (memory.md section
 * 3.3 rule 10). A Note from before that rule can still have one. It goes away with `user_facts`.
 */
const NOT_IN_SETTINGS = sql`not exists (
  select 1 from ${userFacts} as claim
   where claim.id = one.value ->> 'claimId'
     and claim.key in (${sql.join(
       SETTING_CLAIM_KEYS.map((key) => sql`${key}`),
       sql`, `,
     )})
)`;

const FORGOTTEN = JSON.stringify({ state: { status: "retired", reason: FORGOTTEN_REASON } });

/**
 * The statements that a reader can give: each active one, and each older one whose text the user did
 * not tell Alfred to forget. The text decides, because a user can say A, then B, then A again. When
 * the user then forgets A, the first A goes too.
 */
const givenStatements = (statements: AnyPgColumn): SQL =>
  statementsWhere(
    statements,
    sql`${NOT_IN_SETTINGS} and (${IS_ACTIVE} or one.value ->> 'text' not in (
      select gone.value ->> 'text' from jsonb_array_elements(${statements}) as gone
       where gone.value @> ${FORGOTTEN}::jsonb
    ))`,
  );

const HOLDS = sql`${IS_ACTIVE}
  and (one.value ->> 'trueUntil' is null or (one.value ->> 'trueUntil')::timestamptz > now())
  and ${NOT_IN_SETTINGS}`;

/**
 * The statements that hold, in their order: active, not past the end, and not in Settings. It is the
 * one rule for the list, the search, and the prompt, so a match and the text that a reader sees
 * agree. A statement that starts in the future stays in, and its reader gives the start.
 */
const heldStatements = (statements: AnyPgColumn): SQL => statementsWhere(statements, HOLDS);

/** {@link HOLDS} for a statement that code has read already. */
const holdsAt = ({ state, trueUntil }: NoteStatement, now: Date): boolean =>
  state.status === "active" && (trueUntil === null || new Date(trueUntil) > now);

/** The statements that a reader selects. They can be a part of a version, or none. */
const readStatementsSchema = z.array(noteStatementSchema);

/** The rank of each statement that matches a search, by its id. */
const matchRanksSchema = z.record(z.string(), z.number());

const isFromUser = ({ mark }: NoteStatement): boolean => FROM_USER[mark];

/**
 * The statements in the order that a reader with a limit takes them: the lowest rank first. A later
 * rank decides only when the ones before it are equal, and then the newest comes first. A writer
 * adds a statement at the end, so the place gives the age.
 */
const inRank = (
  statements: readonly NoteStatement[],
  ...ranks: ((statement: NoteStatement) => number)[]
): NoteStatement[] =>
  statements.toReversed().toSorted((a, b) => {
    const decides = ranks.find((rank) => rank(a) !== rank(b));

    return decides ? decides(a) - decides(b) : 0;
  });

/**
 * An instant in the zone of the user, with the weekday (memory.md section 6.4):
 * `2026-12-28 14:03:07 +05:30 (Monday)`. It is exact to the second, and a script can parse it.
 */
function localInstant(zone: ZoneClock, instant: Date | string): string {
  const { localDate, localTime, utcOffset, weekday } = zone.clock(new Date(instant));

  return `${localDate} ${localTime} ${utcOffset} (${weekday})`;
}

const noteHead = (
  row: Note,
  zone: ZoneClock,
): Omit<NoteOutput, "statements" | "statementsCurrent" | "statementsMatched" | "keys"> => ({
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

/** A Note with its first statements. `matchRanks` is null when the read is not a search. */
function noteOutput(
  row: Note,
  stored: { held: unknown; matchRanks: unknown },
  zone: ZoneClock,
): NoteOutput {
  const held = readStatementsSchema.parse(stored.held);
  const matchRanks = matchRanksSchema.nullable().parse(stored.matchRanks);

  return {
    ...noteHead(row, zone),
    keys: row.thingKeys.map((key) => key.key),
    statementsCurrent: held.length,
    ...(matchRanks ? { statementsMatched: Object.keys(matchRanks).length } : {}),
    statements: inRank(
      held,
      // A high `ts_rank` is a good match, and the lowest rank goes first.
      ({ id }) => -(matchRanks?.[id] ?? 0),
      (one) => (isFromUser(one) ? 0 : 1),
    )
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
    /** In a search, the {@link matchRanksSchema} object of the statements that match. */
    matchRanks?: (statements: AnyPgColumn) => SQL;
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
      matchRanks: order.matchRanks?.(notes.statements) ?? sql`null`,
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

  const items = fitPage(
    rows
      .slice(0, limit)
      .map(({ held, matchRanks, ...row }) =>
        noteOutput(row, { held, matchRanks }, inZone(timezone)),
      ),
    [],
  );

  return {
    status: "listed",
    items,
    next: rows.length > items.length ? (rows[items.length - 1]?.id ?? null) : null,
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

/** A statement in full. `givenIds` are the ids that a read of this Note gives. */
function statementDetail(
  { id, text, mark, state, trueFrom, trueUntil, citations, link }: NoteStatement,
  givenIds: ReadonlySet<NoteStatement["id"]>,
  zone: ZoneClock,
): NoteDetailOutput["statements"][number] {
  const instantOrNull = (at: string | null) => (at === null ? null : localInstant(zone, at));

  return {
    id,
    text,
    mark: MARKS[mark],
    status: state.status,
    ...(state.status === "superseded" && givenIds.has(state.by) ? { supersededBy: state.by } : {}),
    ...(state.status === "retired"
      ? { retired: { reason: state.reason, at: localInstant(zone, state.at) } }
      : {}),
    ...(state.status === "rejected" ? { rejection: citationOutput(state.citation, zone) } : {}),
    trueFrom: instantOrNull(trueFrom),
    trueUntil: instantOrNull(trueUntil),
    citations: citations.map((citation) => citationOutput(citation, zone)),
    ...(link ? { link } : {}),
  };
}

/**
 * One page of a Note in full, with the statements that no longer hold. An id that is not the user's
 * and a Note with no statement to give read the same. The active statements come first. The cursor
 * names the version, and a cursor of an older version is unknown. The older version can hold a
 * statement that the user then told Alfred to forget.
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
  const from = cursor === undefined ? { version: row.id, offset: 0 } : parseNoteCursor(cursor);

  const statements = inRank(readStatementsSchema.parse(row.given), ({ state }) =>
    state.status === "active" ? 0 : 1,
  );

  if (from?.version !== row.id || from.offset >= statements.length) {
    return {
      status: "unknown_cursor",
      message:
        "The cursor is not from this Note, or the Note changed after the previous page. Omit the cursor to read the first page again.",
    };
  }

  const givenIds = new Set(statements.map(({ id }) => id));
  const zone = inZone(timezone);

  const head = {
    ...noteHead(row, zone),
    keys: row.thingKeys,
    thingKind: row.thingKind,
    matterOrigin: row.matterOrigin,
    matterWords: row.matterWords,
    statementsTotal: statements.length,
  };

  const page = fitPage(
    statements
      .slice(from.offset, from.offset + NOTE_PAGE_STATEMENTS)
      .map((one) => statementDetail(one, givenIds, zone)),
    head,
  );

  const offset = from.offset + page.length;

  return {
    status: "found",
    note: { ...head, statements: page },
    next: offset < statements.length ? formatNoteCursor({ version: row.id, offset }) : null,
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
    matchRanks: (statements) => sql`(
      select coalesce(jsonb_object_agg(one.value ->> 'id', ts_rank(said.words, asked.query)), '{}'::jsonb)
        from jsonb_array_elements(${statements}) as one,
             lateral (select ${wordsOf("english", searchedText(sql`(one.value ->> 'text')`))} as words) as said,
             (select ${anyWordOf("english", query)} as query) as asked
       where ${HOLDS} and said.words @@ asked.query
    )`,
  });
}

/**
 * The most characters of the statement lines in the prompt, about 3,000 tokens (owner, 2026-12-30;
 * memory.md section 6.1). It is an estimate to review with use.
 */
const USER_NOTE_MAX_CHARS = 12_000;

/**
 * The most characters of one statement in the prompt, so a very long one cannot fill or block the
 * front. An escaped character has at most 5, so each cut line fits in {@link USER_NOTE_MAX_CHARS}.
 */
const USER_NOTE_STATEMENT_MAX_CHARS = 1_000;

/** The line of a statement in the prompt. The marks and the dates are outside the element. */
function statementLine(one: NoteStatement, { zone, now }: { zone: ZoneClock; now: Date }): string {
  const day = (instant: string) => formatDay(zone.day(new Date(instant)), "long");
  // The cut comes before the escape, so it cannot split an escaped character.
  const words = sanitizeErrorMessage(one.text, USER_NOTE_STATEMENT_MAX_CHARS);

  const facts = [
    MARKS[one.mark],
    ...(one.trueFrom === null
      ? []
      : [
          `${new Date(one.trueFrom) > now ? "not true yet, starts" : "true from"} ${day(one.trueFrom)}`,
        ]),
    ...(one.trueUntil === null ? [] : [`true until ${day(one.trueUntil)}`]),
    ...(one.text.length > USER_NOTE_STATEMENT_MAX_CHARS
      ? [`cut, the first ${words.length} of ${one.text.length} characters`]
      : []),
  ];

  return `- (${facts.join("; ")}) ${untrustedText({ source: "model", field: "note statement" }, words)}`;
}

/**
 * The front of the user Note: the lines that fit in the prompt, in the order of the Note. A pinned
 * statement goes in first, then what the user said or confirmed, and then the newest. The first
 * line that does not fit ends the front, so a weaker statement never takes the place of a stronger
 * one. The Note keeps each statement that stays out.
 */
function frontOf(
  held: readonly NoteStatement[],
  pins: readonly StatementId[],
  lineOf: (statement: NoteStatement) => string,
) {
  const pinned = new Set(pins);
  const lines = new Map<StatementId, string>();
  let room = USER_NOTE_MAX_CHARS;

  const inOrder = inRank(
    held,
    ({ id }) => (pinned.has(id) ? 0 : 1),
    (statement) => (isFromUser(statement) ? 0 : 1),
  );

  for (const one of inOrder) {
    const line = lineOf(one);

    if (line.length > room) break;
    room -= line.length;
    lines.set(one.id, line);
  }

  return {
    lines: held.flatMap(({ id }) => lines.get(id) ?? []),
    hidden: held.filter(({ id }) => !lines.has(id)),
  };
}

/** The room in the front for one more pin, in the characters of the prompt lines. */
interface UserNoteRoom {
  /** What the pinned statements that hold now leave. It is below zero when an edit made one longer. */
  left: number;
  sizeOf: (statement: NoteStatement) => number;
}

/** The {@link UserNoteRoom} of a version. */
function roomIn(
  { statements, pins }: { statements: readonly NoteStatement[]; pins: readonly StatementId[] },
  clock: { zone: ZoneClock; now: Date },
): UserNoteRoom {
  const sizeOf = (one: NoteStatement): number => statementLine(one, clock).length;

  const left = statements
    .filter((one) => pins.includes(one.id) && holdsAt(one, clock.now))
    .reduce((room, one) => room - sizeOf(one), USER_NOTE_MAX_CHARS);

  return { left, sizeOf };
}

/** The clock of the prompt lines, in the zone of the user. */
const clockOf = async (tx: DbTransaction, userId: string) => ({
  zone: inZone(await settings({ userId, exec: tx }).timezone()),
  now: new Date(),
});

/** The room that the write of a pin checks. The memory page shows the same room. */
export async function userNoteRoom(
  tx: DbTransaction,
  {
    userId,
    ...version
  }: { userId: string; statements: readonly NoteStatement[]; pins: readonly StatementId[] },
): Promise<UserNoteRoom> {
  return roomIn(version, await clockOf(tx, userId));
}

/** A current Note as the memory page shows it. */
export interface PageNote {
  /** The id of the Note, not of a version. */
  id: string;
  subject: Note["subject"];
  title: string;
  /** The room in the front for one more pin. Null on a Note that cannot have pins. */
  pinRoom: number | null;
  /** The statements that hold now, in the order of the Note. */
  statements: (Pick<NoteStatement, "id" | "text" | "mark" | "trueFrom" | "trueUntil"> & {
    pinned: boolean;
    /** The characters that the statement takes in the front. */
    size: number;
  })[];
}

/** The current Notes for the memory page. A Note with no statement that holds is not one of them. */
export async function readPageNotes(tx: DbTransaction, userId: string): Promise<PageNote[]> {
  const rows = await tx
    .select({
      noteId: notes.noteId,
      subject: notes.subject,
      title: notes.title,
      held: heldStatements(notes.statements),
    })
    .from(notes)
    .where(and(eq(notes.userId, userId), isNull(notes.supersededAt)))
    .orderBy(notes.noteId);

  const page: PageNote[] = [];
  const clock = await clockOf(tx, userId);

  for (const { noteId, subject, title, held } of rows) {
    const statements = readStatementsSchema.parse(held);

    if (statements.length === 0) continue;
    const pins = await latestPins(tx, { userId, noteId, subject });
    const room = roomIn({ statements, pins }, clock);

    page.push({
      id: noteId,
      subject,
      title,
      pinRoom: subject === "user" ? room.left : null,
      statements: statements.map((one) => ({
        id: one.id,
        text: one.text,
        mark: one.mark,
        pinned: pins.includes(one.id),
        size: room.sizeOf(one),
        trueFrom: one.trueFrom,
        trueUntil: one.trueUntil,
      })),
    });
  }

  return page;
}

/** The Background text of the user, or null when the user set none. */
export async function readBackground(userSettings: UserSettings): Promise<string | null> {
  const value = (await userSettings.get(BACKGROUND_SETTING_KEY))?.value;

  return isNonBlankString(value) ? sanitizeErrorMessage(value.trim(), BACKGROUND_TEXT_MAX) : null;
}

/** The values in Settings that replace a statement (memory.md section 3.3 rule 10). */
async function settingValues(userId: string): Promise<{ field: string; text: string }[]> {
  const userSettings = settings({ userId });

  const values = [
    { field: "home place", text: await readStatedPlace(userId, userSettings) },
    { field: "background", text: await readBackground(userSettings) },
  ];

  return values.flatMap(({ field, text }) => (text === null ? [] : { field, text }));
}

/** A statement that holds now, with the Note that it is in. */
export interface HeldStatement {
  noteId: string;
  /** When the version that the read gave was written. */
  writtenAt: Date;
  /** The title of the Note. Null for the user Note. */
  about: string | null;
  statement: NoteStatement;
}

/**
 * The statements that hold now over all the current Notes: the ones that the user said or confirmed
 * first, and then the ones of the last changed Note.
 */
export async function readHeldStatements(userId: string, limit: number): Promise<HeldStatement[]> {
  const rows = await db()
    .select({
      noteId: notes.noteId,
      writtenAt: notes.createdAt,
      subject: notes.subject,
      title: notes.title,
      held: heldStatements(notes.statements),
    })
    .from(notes)
    .where(and(eq(notes.userId, userId), isNull(notes.supersededAt)))
    .orderBy(desc(notes.createdAt), desc(notes.id));

  return rows
    .flatMap(({ noteId, writtenAt, subject, title, held }) =>
      readStatementsSchema.parse(held).map((statement) => ({
        noteId,
        writtenAt,
        about: subject === "user" ? null : title,
        statement,
      })),
    )
    .toSorted((a, b) => Number(isFromUser(b.statement)) - Number(isFromUser(a.statement)))
    .slice(0, limit);
}

/**
 * What the user said, confirmed, or set, one line each, for a prompt that needs the words only. The
 * caller puts the lines in an untrusted element.
 */
export async function readConfirmedLines(userId: string, limit: number): Promise<string[]> {
  const [held, fromSettings] = await Promise.all([
    readHeldStatements(userId, limit),
    settingValues(userId),
  ]);

  return [
    ...fromSettings.map(({ field, text }) => `${field}: ${text}`),
    ...held
      .filter(({ statement }) => isFromUser(statement))
      .map(({ about, statement }) =>
        about === null ? statement.text : `${about}: ${statement.text}`,
      ),
  ].slice(0, limit);
}

/**
 * The user Note for a prompt, with the values about the user that live in Settings. The caller
 * freezes the text with the prompt. The marks and the dates are outside the element, so the words of
 * a statement cannot give them. The words go in an element: the row does not prove that the user typed them (docs/theory/untrusted-text.md section 4), so the
 * prompt also needs `UNTRUSTED_TEXT_RULE`. The days are in the zone of the user. The block names no
 * tool, because a run can lack it. When the Note is too large, the last line counts the statements
 * that are not shown, and gives the `ref` that reads them. The settings have their own length
 * limits, so they take no room from the statements.
 */
export async function readUserNoteGrounding(
  userId: string,
  timezone: IanaTimezone,
): Promise<UserNoteGrounding> {
  const [[row], values] = await Promise.all([
    db()
      .select({ ref: notes.noteId, held: heldStatements(notes.statements) })
      .from(notes)
      .where(and(currentNotesOf(userId), eq(notes.subject, "user"))),
    settingValues(userId),
  ]);

  const held = readStatementsSchema.parse(row?.held ?? []);

  if (held.length === 0 && values.length === 0) return { front: "", text: "" };

  const pins = row ? await latestPins(db(), { userId, noteId: row.ref, subject: "user" }) : [];
  const clock = { zone: inZone(timezone), now: new Date() };
  const { lines, hidden } = frontOf(held, pins, (one) => statementLine(one, clock));

  const fromSettings = values.map(
    ({ field, text }) =>
      `- (set_by_user; ${field}) ${untrustedText({ source: "model", field }, text)}`,
  );

  const front = [...fromSettings, ...lines].join("\n");
  const hiddenFromUser = hidden.filter(isFromUser).length;

  if (hidden.length > 0) {
    logger.info(
      {
        event: "user_note_front_limited",
        userId,
        hidden: hidden.length,
        hiddenFromUser,
        frontChars: front.length,
      },
      "The prompt shows a part of the user Note",
    );
  }

  return {
    front,
    text: [
      "The user Note: what Alfred knows about the user that no connected service owns. The mark before each statement says who stands behind it. `set_by_user` is a value that the user set in Settings. `unconfirmed` is a conclusion of Alfred, so it is weak evidence. When the user says something different, the user is right.",
      front,
      ...(!row || hidden.length === 0
        ? []
        : [
            `This is part of the user Note, \`ref\` ${row.ref}. Current statements that are not shown: ${hidden.length}. The user said or confirmed ${hiddenFromUser} of them. Do not conclude that something is unknown because it is absent here.`,
          ]),
    ].join("\n\n"),
  };
}
