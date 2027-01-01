import { z } from "zod";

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

const STATEMENT_ID_SUFFIX_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

const STATEMENT_ID_SUFFIX = "[0-9a-z]{12}";

export const STATEMENT_ID_PATTERN = `^st_${STATEMENT_ID_SUFFIX}$`;

export const statementIdSchema = z.templateLiteral([
  "st_",
  z.string().regex(new RegExp(STATEMENT_ID_SUFFIX)),
]);

export type StatementId = z.infer<typeof statementIdSchema>;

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
