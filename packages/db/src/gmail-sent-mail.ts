import { sql, type SQL } from "drizzle-orm";
import { documents } from "./schema/documents";

/**
 * "Did the user send this stored Gmail message?" in SQL, over the `documents` columns. This file
 * is the one owner of the SQL sent rule. It sits below every reader (triage's inbox filters and
 * the footprint projection's outbound leg), so no reader keeps its own copy and no import closes
 * a module cycle. The JS twins: `isSentGmailMetadata` in `@alfred/contracts` reads the stored
 * metadata, and the Gmail reducer's sent rule reads the raw message labels too.
 */

/**
 * Sent per the stored metadata: `metadata.isSent`, or a `SENT` label in `metadata.labelIds`. The
 * SQL twin of `isSentGmailMetadata`. Never null: a row with no metadata reads as not sent.
 */
export function gmailSentSql(): SQL<boolean> {
  return sql<boolean>`(COALESCE((${documents.metadata} ->> 'isSent')::boolean, false)
    OR COALESCE(${documents.metadata} -> 'labelIds', '[]'::jsonb) ? 'SENT')`;
}

/** The inbox filter: the stored metadata does not say sent. */
export function notSentGmailDocumentWhere(): SQL<boolean> {
  return sql<boolean>`NOT ${gmailSentSql()}`;
}

/**
 * Sent per every signal the Gmail reducer's sent rule reads: the stored metadata
 * ({@link gmailSentSql}) or a `SENT` label in the raw message. A superset of the metadata rule,
 * so a prefilter on it never drops a mail the reducer would call sent. It reads `documents.raw`,
 * so keep it off a hot inbox path. Never null.
 */
export function gmailSentMessageSql(): SQL<boolean> {
  return sql<boolean>`(${gmailSentSql()}
    OR COALESCE(${documents.raw} -> 'labelIds', '[]'::jsonb) ? 'SENT')`;
}

/**
 * The stored labels cannot say sent or not: {@link gmailSentMessageSql} is false, and neither the
 * metadata nor the raw message holds an array of labels. A reader that must see every mail the
 * user sent counts these rows as blindness, not as received mail.
 */
export function gmailSentUnknowableSql(): SQL<boolean> {
  return sql<boolean>`(NOT ${gmailSentMessageSql()}
    AND COALESCE(jsonb_typeof(${documents.metadata} -> 'labelIds'), '') <> 'array'
    AND COALESCE(jsonb_typeof(${documents.raw} -> 'labelIds'), '') <> 'array')`;
}
