import { USER_EDIT_ACTIONS, type ClaimProducer } from "@alfred/contracts";
import {
  LINK_KINDS,
  MATTER_ORIGINS,
  MATTER_STATUSES,
  NONBLANK_PATTERN,
  NOTE_CITATION_KINDS,
  NOTE_SUBJECTS,
  OTHER_KIND_PATTERN,
  STATEMENT_ID_PATTERN,
  STATEMENT_MARKS,
  STATEMENT_STATUSES,
  THING_KINDS,
  USER_CITATION_KINDS,
  USER_WORDS_ACTIONS,
  WORDS_KEY_PATTERN,
  type LinkKind,
  type MatterOrigin,
  type MatterStatus,
  type NoteKey,
  type NoteStatement,
  type NoteSubject,
  type OpenThingKind,
  type StatementId,
} from "@alfred/contracts/notes";
import type { RegistrableDomain } from "@alfred/contracts/thing-key";
import { sql, type SQL } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { createId, inList, lifecycle_dates } from "../helpers";
import { user } from "./auth";
import { observations } from "./user-model";

/** A test of a text column on a pattern of `@alfred/contracts/notes`. A constant, never user input. */
const matches = (column: AnyPgColumn, pattern: string): SQL =>
  sql`${column} ~ ${sql.raw(`'${pattern}'`)}`;

/** A known value of an open list, or `other: <name>` (memory.md section 3.3 rule 9). */
const inOpenList = (column: AnyPgColumn, values: readonly string[]): SQL =>
  sql`(${column} IN (${inList(values)}) OR ${matches(column, OTHER_KIND_PATTERN)})`;

// The jsonpath tests below take constants only, never user input.

/** `path` is one of `values`. */
const pathIn = (path: string, values: readonly string[]): string =>
  `(${values
    .toSorted()
    .map((value) => `${path} == "${value}"`)
    .join(" || ")})`;

/** `path` is a string that is not empty. */
const pathText = (path: string): string => `(${path}.type() == "string" && ${path} != "")`;

/** `path` is an array, and each element of it passes `test`. */
const pathEach = (path: string, test: string): string =>
  `(${path}.type() == "array" && !exists(${path}[*] ? (!exists(@ ? (${test})))))`;

/**
 * True when the column is an array and each element passes the jsonpath test. The test says what is
 * good, not what is bad: in `strict` mode a missing field or a wrong type makes a test unknown, and
 * an unknown test does not pass. `lax` mode is not safe here, because it reads `[[x]]` as `[x]`, and
 * an object as a list of one. The result is never null, so the CHECK cannot pass on a null.
 */
const eachElement = (column: AnyPgColumn, test: string): SQL =>
  sql`jsonb_path_exists(${column}, ${sql.raw(`'strict $ ? ${pathEach("@", test)}'`)})`;

/** The locator of each citation kind, as jsonpath. The compiler asks for a new kind here. */
const CITATION_LOCATORS = {
  chat_message: `${pathText("@.id")} && ${pathText("@.quote")}`,
  user_edit: `${pathText("@.surface")} && ${pathIn("@.action", USER_EDIT_ACTIONS)} && ${pathText("@.at")}`,
  document: pathText("@.id"),
  observation: pathText("@.id"),
} satisfies Record<(typeof NOTE_CITATION_KINDS)[number], string>;

/** One citation: a known kind, with the locator of that kind. */
const CITATION_SHAPE = NOTE_CITATION_KINDS.toSorted()
  .map((kind) => `(@.kind == "${kind}" && ${CITATION_LOCATORS[kind]})`)
  .join(" || ");

// ---------------------------------------------------------------------------
// notes
// ---------------------------------------------------------------------------

/**
 * A Note (ADR-0137, docs/theory/memory.md section 3): what Alfred knows that no source owns, about
 * the user, a thing, or a matter. One row is one version, with its full header and all of its
 * statements. An edit inserts the next version and sets `superseded_at` on the last one. No writer
 * deletes a version. A Note is never evidence.
 */
export const notes = pgTable(
  "notes",
  {
    /** The id of this version. */
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId("notev")),
    /** The id of the Note. Each version has the same one. */
    noteId: text("note_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    /** When the next version came. Null on the current version. */
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    subject: text("subject").$type<NoteSubject>().notNull(),
    /** One line that the writer gives. */
    title: text("title").notNull(),
    /** The names that no source states: the user's own words for the subject. */
    names: jsonb("names")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Every key of the thing. Empty for the user and for a matter. */
    thingKeys: jsonb("thing_keys")
      .$type<NoteKey[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** What the thing is. Null when a source owns the thing, because that source gives its kind. */
    thingKind: text("thing_kind").$type<OpenThingKind>(),
    matterStatus: text("matter_status").$type<MatterStatus>(),
    matterOrigin: text("matter_origin").$type<MatterOrigin>(),
    /** The user's own words for the matter. Null when the user did not speak about it. */
    matterWords: text("matter_words"),
    /** Parse with `noteStatementsSchema`. A statement that no longer holds stays in the list. */
    statements: jsonb("statements").$type<NoteStatement[]>().notNull(),
    /**
     * The statements that the user pinned to the front of the user Note (memory.md section 6.1). It is
     * not a field of a statement, because the parser of an older build drops an unknown field. Null:
     * the writer of this version did not know the pins. Read it with `latestPins`.
     */
    pinnedStatementIds: jsonb("pinned_statement_ids").$type<StatementId[]>(),
    /** The pipeline, the run, the deployed commit, and the model that wrote this version. */
    producer: jsonb("producer").$type<ClaimProducer>().notNull(),
    ...lifecycle_dates,
  },
  (t) => [
    uniqueIndex("notes_version_idx").on(t.noteId, t.version),
    uniqueIndex("notes_current_idx")
      .on(t.noteId)
      .where(sql`${t.supersededAt} IS NULL`),
    // One Note about the user.
    uniqueIndex("notes_current_user_note_idx")
      .on(t.userId)
      .where(sql`${t.supersededAt} IS NULL AND ${t.subject} = 'user'`),
    index("notes_user_subject_idx").on(t.userId, t.subject),
    check("notes_version_positive", sql`${t.version} >= 1`),
    check("notes_subject_valid", sql`${t.subject} IN (${inList(NOTE_SUBJECTS)})`),
    check("notes_title_shape", matches(t.title, NONBLANK_PATTERN)),
    check("notes_names_shape", eachElement(t.names, `@ like_regex "${NONBLANK_PATTERN}"`)),
    // `self` is the user, so it is not a key of a thing.
    check(
      "notes_thing_keys_shape",
      eachElement(
        t.thingKeys,
        `(${pathText("@.domain")} && ${pathText("@.key")}) || (@.domain == null && @.key like_regex "${WORDS_KEY_PATTERN}")`,
      ),
    ),
    // With no domain key, no source can give the kind. With one, only the writer can know.
    check(
      "notes_thing_header",
      sql`CASE WHEN ${t.subject} = 'thing' THEN ${t.thingKeys} <> '[]'::jsonb AND CASE WHEN ${t.thingKind} IS NULL THEN jsonb_path_exists(${t.thingKeys}, '$[*].domain ? (@ != null)') ELSE ${inOpenList(t.thingKind, THING_KINDS)} END ELSE ${t.thingKeys} = '[]'::jsonb AND ${t.thingKind} IS NULL END`,
    ),
    check(
      "notes_matter_header",
      sql`CASE WHEN ${t.subject} = 'matter' THEN ${t.matterStatus} IS NOT NULL AND ${t.matterStatus} IN (${inList(MATTER_STATUSES)}) AND ${t.matterOrigin} IS NOT NULL AND ${t.matterOrigin} IN (${inList(MATTER_ORIGINS)}) AND (${t.matterWords} IS NULL OR ${matches(t.matterWords, NONBLANK_PATTERN)}) ELSE num_nonnulls(${t.matterStatus}, ${t.matterOrigin}, ${t.matterWords}) = 0 END`,
    ),
    // The writer parses the statements. These checks stop a writer that skips the parse.
    check(
      "notes_statements_shape",
      sql`${t.statements} <> '[]'::jsonb AND ${eachElement(
        t.statements,
        `@.id like_regex "${STATEMENT_ID_PATTERN}" && ${pathIn("@.mark", STATEMENT_MARKS)} && ${pathIn("@.state.status", STATEMENT_STATUSES)}`,
      )}`,
    ),
    // Each citation names its item. A Note and an Alfred output are not kinds, so no statement
    // cites one. The writer still resolves the item: this check reads the shape only.
    check(
      "notes_citations_shape",
      eachElement(
        t.statements,
        `@.citations.size() > 0 && ${pathEach("@.citations", CITATION_SHAPE)}`,
      ),
    ),
    // A `confirm` is not the words of the user, so it cannot carry `user_said` alone.
    check(
      "notes_user_mark_cites_user",
      eachElement(
        t.statements,
        `@.mark == "concluded" || (@.mark == "confirmed" && exists(@.citations[*] ? ${pathIn("@.kind", USER_CITATION_KINDS)})) || (@.mark == "user_said" && exists(@.citations[*] ? (@.kind == "chat_message" || (@.kind == "user_edit" && ${pathIn("@.action", USER_WORDS_ACTIONS)}))))`,
      ),
    ),
    // Only the user Note has a front.
    check(
      "notes_pins_shape",
      sql`${t.pinnedStatementIds} IS NULL OR (${eachElement(t.pinnedStatementIds, `@ like_regex "${STATEMENT_ID_PATTERN}"`)} AND (${t.subject} = 'user' OR ${t.pinnedStatementIds} = '[]'::jsonb))`,
    ),
    check(
      "notes_producer_shape",
      sql`jsonb_typeof(${t.producer}) = 'object' AND ${t.producer} ? 'pipeline'`,
    ),
  ],
);

export type Note = typeof notes.$inferSelect;

export type NewNote = typeof notes.$inferInsert;

// ---------------------------------------------------------------------------
// links
// ---------------------------------------------------------------------------

/** The user's own scope: the user, or a thing that only the user's words name (`NoteKey`). */
const linkEndShape = (domain: AnyPgColumn, key: AnyPgColumn): SQL =>
  sql`CASE WHEN ${domain} IS NULL THEN ${key} = 'self' OR ${matches(key, WORDS_KEY_PATTERN)} ELSE ${domain} <> '' AND ${key} <> '' END`;

/**
 * The link index (docs/theory/memory.md section 6.2): each link between two things, with its
 * history. It is a projection. Code can delete it and build it again from the Note statements and
 * the provider facts. It is never evidence, so a reader that needs evidence follows the source.
 */
export const links = pgTable(
  "links",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId("link")),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Each end is a `NoteKey`. A key with no row in the graph is an open thing. */
    fromDomain: text("from_domain").$type<RegistrableDomain>(),
    fromKey: text("from_key").notNull(),
    toDomain: text("to_domain").$type<RegistrableDomain>(),
    toKey: text("to_key").notNull(),
    kind: text("kind").$type<LinkKind>().notNull(),
    /** When the link was true. A null start is unknown. A null end is still true, or unknown. */
    validFrom: timestamp("valid_from", { withTimezone: true }),
    validTo: timestamp("valid_to", { withTimezone: true }),
    /**
     * The source is one Note statement, or one fact. No FK: a Note id is on many versions. The
     * writer must check the source under `user_id` (memory.md section 6.2).
     */
    noteId: text("note_id"),
    statementId: text("statement_id").$type<StatementId>(),
    factId: text("fact_id").references(() => observations.id, { onDelete: "cascade" }),
    ...lifecycle_dates,
  },
  (t) => [
    index("links_from_idx").on(t.userId, t.fromDomain, t.fromKey),
    index("links_to_idx").on(t.userId, t.toDomain, t.toKey),
    // A statement gives at most one link.
    uniqueIndex("links_statement_idx")
      .on(t.statementId)
      .where(sql`${t.statementId} IS NOT NULL`),
    // The FK action on an observation delete reads this index, not the whole table.
    index("links_fact_idx").on(t.factId),
    check("links_kind_valid", inOpenList(t.kind, LINK_KINDS)),
    check("links_from_shape", linkEndShape(t.fromDomain, t.fromKey)),
    check("links_to_shape", linkEndShape(t.toDomain, t.toKey)),
    check(
      "links_one_source",
      sql`(${t.noteId} IS NULL) = (${t.statementId} IS NULL) AND num_nonnulls(${t.statementId}, ${t.factId}) = 1`,
    ),
    check(
      "links_statement_shape",
      sql`${t.statementId} IS NULL OR (${t.noteId} <> '' AND ${matches(t.statementId, STATEMENT_ID_PATTERN)})`,
    ),
    check(
      "links_valid_window",
      sql`${t.validFrom} IS NULL OR ${t.validTo} IS NULL OR ${t.validTo} >= ${t.validFrom}`,
    ),
  ],
);
