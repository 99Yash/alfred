import { parseEmailAddress, type TriageCategory } from "@alfred/contracts";
import { db } from "@alfred/db";
import { documents, emailTriage } from "@alfred/db/schemas";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";

/**
 * The user's corrections as evidence (`docs/theory/triage.md`, Corrections; principle 5). A
 * correction is an `email_triage` row with `source='user'`, from the rail or from a relabel in
 * Gmail: one shape. Code pins it on its own thread. For other mail from the same sender it is
 * evidence: the model reads the label the user set and judges whether the mail is similar.
 * Alfred's own labels are never read here.
 */

/** The newest corrections that one prompt shows. */
export const SENDER_CORRECTIONS_MAX = 5;

export interface SenderCorrection {
  sourceThreadId: string;
  /** The label the user set. */
  category: TriageCategory;
  correctedAt: Date;
  /** The subject of the thread's labelled mail. Untrusted mail text. */
  subject: string | null;
}

/** `read_failed` lets the trace tell a failed read from "no correction". */
export type SenderCorrectionsRead =
  | { kind: "loaded"; corrections: SenderCorrection[] }
  | { kind: "read_failed"; error: unknown };

/**
 * The newest corrections on threads whose labelled mail is from `senderAddress`, newest first.
 * The row's mail is the thread's newest classified mail. It never throws.
 */
export async function readSenderCorrections(
  userId: string,
  senderAddress: string | null,
): Promise<SenderCorrectionsRead> {
  const address = parseEmailAddress(senderAddress);

  if (!address) return { kind: "loaded", corrections: [] };

  try {
    // `strpos` narrows the rows; the parse below is the match, as the mail-facts reader parses.
    const rows = await db()
      .select({
        sourceThreadId: emailTriage.sourceThreadId,
        category: emailTriage.category,
        correctedAt: emailTriage.overriddenAt,
        subject: documents.title,
        from: sql<string | null>`${documents.metadata}->>'from'`,
      })
      .from(emailTriage)
      .innerJoin(
        documents,
        and(eq(documents.id, emailTriage.documentId), eq(documents.userId, emailTriage.userId)),
      )
      .where(
        and(
          eq(emailTriage.userId, userId),
          eq(emailTriage.source, "user"),
          isNotNull(emailTriage.overriddenAt),
          sql`strpos(lower(${documents.metadata}->>'from'), ${address}) > 0`,
        ),
      )
      .orderBy(desc(emailTriage.overriddenAt))
      .limit(SENDER_CORRECTIONS_MAX * 4);

    const corrections = rows.flatMap((row): SenderCorrection[] =>
      row.correctedAt && parseEmailAddress(row.from) === address
        ? [
            {
              sourceThreadId: row.sourceThreadId,
              category: row.category,
              correctedAt: row.correctedAt,
              subject: row.subject,
            },
          ]
        : [],
    );

    return { kind: "loaded", corrections: corrections.slice(0, SENDER_CORRECTIONS_MAX) };
  } catch (error) {
    return { kind: "read_failed", error };
  }
}
