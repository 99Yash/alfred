import { z } from "zod";
import { isoDateTimeStringSchema } from "./iso-date-time";
import {
  chatMessageEvidenceSchema,
  documentEvidenceSchema,
  observationEvidenceSchema,
  userEditEvidenceSchema,
} from "./memory";
import { parseStoredThingKey, type ThingKey } from "./thing-key";

/**
 * The stored parts of a Note (ADR-0137, docs/theory/memory.md §3 and §4.1). A Note is a page about
 * one subject. Each edit is a new version, and each statement keeps one id across the versions.
 * Import it as `@alfred/contracts/notes`: the key parser reads the Public Suffix List, so the root
 * entry does not export this file.
 */

// ---------------------------------------------------------------------------
// Open lists
// ---------------------------------------------------------------------------

/** The wildcard of an open list: `other: landlord`. The writer gives the name (memory.md §3.3 rule 9). */
export type OtherKind = `other: ${string}`;

const otherKindSchema = z.templateLiteral(["other: ", z.string().regex(/\S/)]);

/** What a thing is, when no source owns it (run-surface.md §6). */
export const THING_KINDS = ["person", "organization", "group", "place", "product"] as const;

export type OpenThingKind = (typeof THING_KINDS)[number] | OtherKind;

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
  z.templateLiteral(["words:", z.string().regex(/\S/)]),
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

/**
 * What a statement cites: an item in the record or the state. No kind exists for a Note or for an
 * Alfred output, so a Note is never evidence (memory.md §3.3 rule 4). A chat citation carries a
 * short quote of the user's message.
 */
const noteCitationSchema = z.discriminatedUnion("kind", [
  chatMessageEvidenceSchema.extend({ quote: z.string().min(1) }),
  userEditEvidenceSchema,
  documentEvidenceSchema,
  observationEvidenceSchema,
]);

type NoteCitation = z.infer<typeof noteCitationSchema>;

export const NOTE_CITATION_KINDS = [
  "chat_message",
  "user_edit",
  "document",
  "observation",
] as const satisfies readonly NoteCitation["kind"][];

/** The citations that only the user gives. */
export const USER_CITATION_KINDS = [
  "chat_message",
  "user_edit",
] as const satisfies readonly NoteCitation["kind"][];

/** Who stands behind a statement: `concluded` means "concluded, not confirmed by you". */
export const STATEMENT_MARKS = ["user_said", "concluded", "confirmed"] as const;

export const STATEMENT_STATUSES = ["active", "superseded", "retired", "rejected"] as const;

const statementIdSchema = z.templateLiteral(["st_", z.string().regex(/^[0-9a-z]{12}$/)]);

export type StatementId = z.infer<typeof statementIdSchema>;

/** A statement that no longer holds stays in each later version, so its id never disappears. */
const statementStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("active") }),
  z.object({ status: z.literal("superseded"), by: statementIdSchema }),
  z.object({ status: z.literal("retired"), reason: z.string().min(1) }),
  z.object({ status: z.literal("rejected") }),
]);

const isUserCitation = (citation: NoteCitation): boolean =>
  USER_CITATION_KINDS.some((kind) => kind === citation.kind);

const noteStatementSchema = z
  .object({
    id: statementIdSchema,
    text: z.string().trim().min(1),
    mark: z.enum(STATEMENT_MARKS),
    state: statementStateSchema,
    citations: z.array(noteCitationSchema).min(1),
    /** When it became true and when it stopped. `null` is unknown, never the write time. */
    trueFrom: isoDateTimeStringSchema.nullable(),
    trueUntil: isoDateTimeStringSchema.nullable(),
    /** The link that the statement gives. The `links` table is a projection of it. */
    link: z.object({ from: noteKeySchema, to: noteKeySchema, kind: linkKindSchema }).optional(),
  })
  .refine((s) => s.mark === "concluded" || s.citations.some(isUserCitation), {
    message: "a statement that the user said or confirmed cites a chat turn or a user edit",
  });

export type NoteStatement = z.infer<typeof noteStatementSchema>;

/** The statements of one version. Each id occurs one time. */
export const noteStatementsSchema = z
  .array(noteStatementSchema)
  .min(1)
  .refine((all) => new Set(all.map((s) => s.id)).size === all.length, {
    message: "a statement id occurs two times",
  });

// ---------------------------------------------------------------------------
// The header
// ---------------------------------------------------------------------------

export const NOTE_SUBJECTS = ["user", "thing", "matter"] as const;

export type NoteSubject = (typeof NOTE_SUBJECTS)[number];

export const MATTER_STATUSES = ["open", "closed"] as const;

export type MatterStatus = (typeof MATTER_STATUSES)[number];

/** `asked`: the user asked Alfred to watch it. `noticed`: Alfred saw it. */
export const MATTER_ORIGINS = ["asked", "noticed"] as const;

export type MatterOrigin = (typeof MATTER_ORIGINS)[number];
