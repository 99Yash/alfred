import { z } from "zod";
import { isoDateTimeStringSchema } from "./iso-date-time";

/**
 * The parts of a Note that a tool input or a browser names. They are apart from `./notes`, because
 * the root entry exports them and `./notes` reads the Public Suffix List.
 */

export const NOTE_SUBJECTS = ["user", "thing", "matter"] as const;

export type NoteSubject = (typeof NOTE_SUBJECTS)[number];

export const MATTER_STATUSES = ["open", "closed"] as const;

export type MatterStatus = (typeof MATTER_STATUSES)[number];

/** Who stands behind a statement: `concluded` means "concluded, not confirmed by you". */
export const STATEMENT_MARKS = ["user_said", "concluded", "confirmed"] as const;

/**
 * The most characters of one statement in the prompt (memory.md section 6.1). The Note keeps the full
 * words, and the memory page says when a run reads only a part.
 */
export const NOTE_STATEMENT_PROMPT_MAX = 1_000;

/**
 * Two statements with equal keys have the same words, so an act of the user on one value reaches both
 * (memory.md section 4.2). The server and the page compare with it. It is never stored.
 */
export const wordsKey = (text: string): string => text.normalize("NFKC").toLowerCase().trim();

const STATEMENT_ID_SUFFIX_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

const STATEMENT_ID_SUFFIX = "[0-9a-z]{12}";

export const STATEMENT_ID_PATTERN = `^st_${STATEMENT_ID_SUFFIX}$`;

export const statementIdSchema = z.templateLiteral([
  "st_",
  z.string().regex(new RegExp(STATEMENT_ID_SUFFIX)),
]);

export type StatementId = z.infer<typeof statementIdSchema>;

/** A statement of a {@link pageNoteSchema}. */
export const pageNoteStatementSchema = z.object({
  id: statementIdSchema,
  text: z.string(),
  mark: z.enum(STATEMENT_MARKS),
  pinned: z.boolean(),
  /** The characters that the statement takes in the front. */
  size: z.number(),
  trueFrom: isoDateTimeStringSchema.nullable(),
  trueUntil: isoDateTimeStringSchema.nullable(),
});

/**
 * A current Note as the memory page shows it: only the statements that hold now. The server reads it
 * from the table, and the synced Note is this object with the fields of a sync row.
 */
export const pageNoteSchema = z.object({
  /** The id of the Note, not of a version. */
  id: z.string(),
  subject: z.enum(NOTE_SUBJECTS),
  title: z.string(),
  /**
   * The characters that the front of the user Note has left for a new pin. Null on each other Note,
   * because only the user Note can have pins (memory.md section 6.1).
   */
  pinRoom: z.number().nullable(),
  /** In the order of the Note: the newest is last. */
  statements: z.array(pageNoteStatementSchema),
});

export type PageNote = z.infer<typeof pageNoteSchema>;

/**
 * A new statement id from a client, so its optimistic row and the stored statement have one id. The
 * server makes its ids with `createId("st")`, which has the same shape.
 */
export function newStatementId(): StatementId {
  const suffix = Array.from(
    crypto.getRandomValues(new Uint8Array(12)),
    (byte) => STATEMENT_ID_SUFFIX_CHARS[byte % STATEMENT_ID_SUFFIX_CHARS.length],
  ).join("");

  return statementIdSchema.parse(`st_${suffix}`);
}
