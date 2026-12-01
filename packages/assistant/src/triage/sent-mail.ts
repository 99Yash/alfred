import { parseEmailAddress } from "@alfred/contracts";

/**
 * "Did the user send this?" for triage. The SQL rule has one owner below triage and knowledge,
 * `@alfred/db/gmail-sent-mail`; the inbox filters are re-exported from it here for the callers
 * that already read them through triage. The JS twin is `isSentGmailMetadata`.
 */
export { gmailSentSql, notSentGmailDocumentWhere } from "@alfred/db/gmail-sent-mail";

/**
 * Could a stored "not sent" doc still be the user's sent mail? If not, skip the
 * live Gmail check (#439). `isSent` is frozen at ingest, so a message caught
 * mid-send stays "received" (#306); but such a message has the user's own `From`.
 * Pass the authoritative mailbox address, never `identity.email`: its fallback
 * breaks a second mailbox. Accepted gap: a send-as alias skips the check.
 */
export function mayBeUnflaggedSentMail(args: {
  /** Raw envelope `From`, not `effectiveAuthor`. */
  fromHeader: string | null;
  /** From the credential label only. Null runs the live check. */
  mailboxAddress: string | null;
}): boolean {
  const from = parseEmailAddress(args.fromHeader);

  if (!from) return true;
  const mailboxAddress = parseEmailAddress(args.mailboxAddress);

  if (!mailboxAddress) return true;

  return from === mailboxAddress;
}
