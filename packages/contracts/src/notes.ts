import { z } from "zod";
import { isoDateTimeStringSchema } from "./iso-date-time";
import {
  chatMessageEvidenceSchema,
  documentEvidenceSchema,
  observationEvidenceSchema,
  userEditEvidenceSchema,
  type UserEditAction,
} from "./memory";
import { MATTER_STATUSES } from "./note-kinds";
import { parseStoredThingKey, type ThingKey } from "./thing-key";

/**
 * The stored parts of a Note (ADR-0137, docs/theory/memory.md §3 and §4.1). A Note is a page about
 * one subject. Each edit is a new version, and each statement keeps one id across the versions.
 * Import it as `@alfred/contracts/notes`: the key parser reads the Public Suffix List, so the root
 * entry does not export this file.
 */

export { MATTER_STATUSES, NOTE_SUBJECTS, type MatterStatus, type NoteSubject } from "./note-kinds";

// ---------------------------------------------------------------------------
// Patterns
// ---------------------------------------------------------------------------

/**
 * The characters of `\s`, one by one. Postgres reads `\s` by locale, so the two dialects do not
 * agree on it. The parsers here and the CHECKs of the `notes` and `links` tables read the same
 * patterns. Each one uses only syntax that JavaScript, Postgres, and `like_regex` read the same way.
 */
const BLANKS =
  "\\u0009-\\u000d\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff";

const NAME_START = `[${BLANKS}]*[^${BLANKS}]`;

/** Text with at least one character that is not blank. */
export const NONBLANK_PATTERN = `^${NAME_START}`;

export const OTHER_KIND_PATTERN = `^other: ${NAME_START}`;

export const WORDS_KEY_PATTERN = `^words:${NAME_START}`;

const STATEMENT_ID_SUFFIX = "[0-9a-z]{12}";

export const STATEMENT_ID_PATTERN = `^st_${STATEMENT_ID_SUFFIX}$`;

/**
 * The name after a prefix. A template literal must match to its end, so the pattern reads the full
 * name, with its spaces and its newlines.
 */
const nameSuffixSchema = z.string().regex(new RegExp(`${NAME_START}[\\s\\S]*`));

const nonblankTextSchema = z.string().trim().min(1);

// ---------------------------------------------------------------------------
// Open lists
// ---------------------------------------------------------------------------

/** The wildcard of an open list: `other: landlord`. The writer gives the name (memory.md §3.3 rule 9). */
export type OtherKind = `other: ${string}`;

const otherKindSchema = z.templateLiteral(["other: ", nameSuffixSchema]);

/** What a thing is, when no source owns it (run-surface.md §6). */
export const THING_KINDS = ["person", "organization", "group", "place", "product"] as const;

export type OpenThingKind = (typeof THING_KINDS)[number] | OtherKind;

const thingKindSchema = z.union([z.enum(THING_KINDS), otherKindSchema]);

/** How two things relate (memory.md §6.2). */
export const LINK_KINDS = ["works_at", "reports_to", "member_of", "family"] as const;

export type LinkKind = (typeof LINK_KINDS)[number] | OtherKind;

const linkKindSchema = z.union([z.enum(LINK_KINDS), otherKindSchema]);

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/**
 * One end of a link, and one key of the thing that a Note is about. A thing that a source names has
 * its {@link ThingKey}. A `null` domain is the user's own scope: `self` is the user, and `words:` is
 * a thing that only the user's words name ("my son Alfred", memory.md §6.2).
 */
export type NoteKey =
  | ThingKey
  | { readonly domain: null; readonly key: "self" | `words:${string}` };

const ownScopeKeySchema = z.union([
  z.literal("self"),
  z.templateLiteral(["words:", nameSuffixSchema]),
]);

/** The parser of a stored key. `thingKey` owns the canonical form of a key with a domain. */
const noteKeySchema = z
  .object({ domain: z.string().nullable(), key: z.string() })
  .transform((stored, ctx): NoteKey => {
    const thing = parseStoredThingKey(stored);

    if (thing) return thing;

    const own = ownScopeKeySchema.safeParse(stored.key);

    if (stored.domain === null && own.success) return { domain: null, key: own.data };

    ctx.addIssue({ code: "custom", message: "not a key of a thing" });

    return z.NEVER;
  });

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

const noteChatCitationSchema = chatMessageEvidenceSchema.extend({ quote: z.string().min(1) });

/**
 * What a statement cites: an item in the record or the state. No kind exists for a Note or for an
 * Alfred output, so a Note is never evidence (memory.md §3.3 rule 4). A chat citation carries a
 * short quote of the user's message.
 */
const noteCitationSchema = z.discriminatedUnion("kind", [
  noteChatCitationSchema,
  userEditEvidenceSchema,
  documentEvidenceSchema,
  observationEvidenceSchema,
]);

type NoteCitation = z.infer<typeof noteCitationSchema>;

/** The kinds, read off the parser, so a new kind joins. */
export const NOTE_CITATION_KINDS = noteCitationSchema.options.map(
  (option) => option.shape.kind.value,
);

/** The citations that only the user gives. */
export const USER_CITATION_KINDS = [
  "chat_message",
  "user_edit",
] as const satisfies readonly NoteCitation["kind"][];

/** The edits that supply the user's words. A `confirm` keeps the words of another author. */
export const USER_WORDS_ACTIONS = ["create", "edit"] as const satisfies readonly UserEditAction[];

/** Who stands behind a statement: `concluded` means "concluded, not confirmed by you". */
export const STATEMENT_MARKS = ["user_said", "concluded", "confirmed"] as const;

const statementIdSchema = z.templateLiteral([
  "st_",
  z.string().regex(new RegExp(STATEMENT_ID_SUFFIX)),
]);

export type StatementId = z.infer<typeof statementIdSchema>;

/**
 * The act that rejected a statement: "you said X is not true [cite]" (memory.md §4.2). It is apart
 * from the citations of the statement, which support the words. An act on the memory page has no
 * row of its own.
 */
const rejectionCitationSchema = z.discriminatedUnion("kind", [
  noteChatCitationSchema,
  userEditEvidenceSchema.extend({ action: z.literal("reject") }),
]);

/**
 * The `reason` of a retired statement that the user told Alfred to forget (memory.md §4.2). It does
 * not say that the words are false. The version keeps the statement, and no reader gives it.
 */
export const FORGOTTEN_REASON = "forgotten";

/** A statement that no longer holds stays in each later version, so its id never disappears. */
const statementStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("active") }),
  z.object({ status: z.literal("superseded"), by: statementIdSchema }),
  z.object({
    status: z.literal("retired"),
    reason: z.string().min(1),
    at: isoDateTimeStringSchema,
  }),
  z.object({ status: z.literal("rejected"), citation: rejectionCitationSchema }),
]);

/** The statuses, read off the parser, so a new status joins. */
export const STATEMENT_STATUSES = statementStateSchema.options.map(
  (option) => option.shape.status.value,
);

const isUserCitation = (citation: NoteCitation): boolean =>
  USER_CITATION_KINDS.some((kind) => kind === citation.kind);

/** True when the citation can hold the words of the user: a chat message, or an edit with new text. */
const suppliesUserWords = (citation: NoteCitation): boolean =>
  citation.kind === "chat_message" ||
  (citation.kind === "user_edit" &&
    USER_WORDS_ACTIONS.some((action) => action === citation.action));

/** One statement. A reader of a part of a version parses with it. */
export const noteStatementSchema = z
  .object({
    id: statementIdSchema,
    text: nonblankTextSchema,
    mark: z.enum(STATEMENT_MARKS),
    state: statementStateSchema,
    citations: z.array(noteCitationSchema).min(1),
    /** When it became true and when it stopped. `null` is unknown, never the write time. */
    trueFrom: isoDateTimeStringSchema.nullable(),
    trueUntil: isoDateTimeStringSchema.nullable(),
    /** The link that the statement gives. The `links` table is a projection of it. */
    link: z.object({ from: noteKeySchema, to: noteKeySchema, kind: linkKindSchema }).optional(),
    /**
     * The `user_facts` row that this statement carries. Only the import of the claims sets it
     * (`knowledge/claim-notes.ts`), and it goes away with that table.
     */
    claimId: z.string().min(1).optional(),
  })
  .refine((s) => s.mark !== "user_said" || s.citations.some(suppliesUserWords), {
    message: "a statement that the user said cites a chat turn, or an edit with the user's words",
  })
  .refine((s) => s.mark !== "confirmed" || s.citations.some(isUserCitation), {
    message: "a statement that the user confirmed cites a chat turn or a user edit",
  })
  .refine(
    (s) =>
      s.trueFrom === null ||
      s.trueUntil === null ||
      new Date(s.trueFrom).getTime() <= new Date(s.trueUntil).getTime(),
    { message: "a statement stops before it starts" },
  );

export type NoteStatement = z.infer<typeof noteStatementSchema>;

/** True when no chain of `superseded.by` comes back to a statement that it left. */
function supersessionEnds(all: readonly NoteStatement[]): boolean {
  const next = new Map(all.map((s) => [s.id, s.state.status === "superseded" ? s.state.by : null]));
  const ended = new Set<StatementId>();

  for (const start of next.keys()) {
    const chain = new Set<StatementId>();

    for (let id: StatementId | null = start; id && !ended.has(id); id = next.get(id) ?? null) {
      if (chain.has(id)) return false;
      chain.add(id);
    }

    for (const id of chain) ended.add(id);
  }

  return true;
}

/**
 * The statements of one version. Each id occurs one time. A statement that no longer holds stays in
 * the version, so the statement that supersedes it is there too.
 */
export const noteStatementsSchema = z
  .array(noteStatementSchema)
  .min(1)
  .refine((all) => new Set(all.map((s) => s.id)).size === all.length, {
    message: "a statement id occurs two times",
  })
  .refine(
    (all) => {
      const ids = new Set(all.map((s) => s.id));

      return all.every((s) => s.state.status !== "superseded" || ids.has(s.state.by));
    },
    { message: "a statement is superseded by a statement that is not in this version" },
  )
  .refine(supersessionEnds, { message: "a statement supersedes itself, directly or in a chain" });

// ---------------------------------------------------------------------------
// The header
// ---------------------------------------------------------------------------

/** `asked`: the user asked Alfred to watch it. `noticed`: Alfred saw it. */
export const MATTER_ORIGINS = ["asked", "noticed"] as const;

export type MatterOrigin = (typeof MATTER_ORIGINS)[number];

const headerTextShape = {
  /** One line that the writer gives. */
  title: nonblankTextSchema,
  /** The names that no source states. */
  names: z.array(nonblankTextSchema).default([]),
};

/** A field that does not apply to the subject. The input can leave it out. */
const absent = z.null().default(null);

const noThingShape = { thingKeys: z.tuple([]).default([]), thingKind: absent };

const noMatterShape = { matterStatus: absent, matterOrigin: absent, matterWords: absent };

/**
 * The header of one version, as one parse. The names are the columns of the `notes` table, and the
 * output has each column.
 *
 * A thing has at least one key, and `self` is not one: the user has the user Note. The kind is
 * required when no key has a domain, because then no source can give it. When a key has a domain,
 * a source can own the thing and give its kind. This parse cannot know that, so a `null` kind
 * passes. The writer must look for the source, and it must set the kind when no source owns the
 * thing.
 *
 * The parse reads the stored form of a key. A writer builds a key with `thingKey`.
 */
export const noteHeaderSchema = z.discriminatedUnion("subject", [
  z.object({
    subject: z.literal("user"),
    ...headerTextShape,
    ...noThingShape,
    ...noMatterShape,
  }),
  z
    .object({
      subject: z.literal("thing"),
      ...headerTextShape,
      thingKeys: z
        .array(noteKeySchema)
        .min(1)
        .refine((keys) => !keys.some((key) => key.domain === null && key.key === "self"), {
          message: "`self` is the user, not a thing",
        }),
      thingKind: thingKindSchema.nullable().default(null),
      ...noMatterShape,
    })
    .refine((h) => h.thingKind !== null || h.thingKeys.some((key) => key.domain !== null), {
      path: ["thingKind"],
      message: "a thing with no key from a source needs a kind",
    }),
  z.object({
    subject: z.literal("matter"),
    ...headerTextShape,
    ...noThingShape,
    matterStatus: z.enum(MATTER_STATUSES),
    matterOrigin: z.enum(MATTER_ORIGINS),
    /** The user's own words. Null when the user did not speak about the matter. */
    matterWords: nonblankTextSchema.nullable().default(null),
  }),
]);

export type NoteHeader = z.infer<typeof noteHeaderSchema>;
