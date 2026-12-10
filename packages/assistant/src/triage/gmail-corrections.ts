import { mapConcurrent, typedEntries, type TriageCategory } from "@alfred/contracts";
import { emailTriage, documents } from "@alfred/db/schemas";
import { gmailMailboxWritesEnabled } from "@alfred/env/server";
import { ensureAlfredLabels, gmailMailbox } from "@alfred/integrations/google";
import { logger } from "@alfred/logging";
import { and, eq } from "drizzle-orm";
import { loadGoogleCredentialOrThrow } from "./gmail-reconcile";
import { withTriageThreadLock, writeTriageCorrection } from "./store";

/**
 * A relabel in Gmail is a correction (`docs/theory/triage.md`, Corrections; triage-theory-v1
 * slice 5). The Gmail history names the threads whose labels changed. It does not say who changed
 * them, and Alfred's own label writes appear in it too.
 *
 * So no history event is a correction by itself. {@link reconcileThreadLabel} is the one Alfred
 * label writer: it converges Gmail to the row's category and then records the label on
 * `appliedLabelId`. A correction is a live disagreement with a confirmed write: the row's
 * `appliedLabelId` is the label of its own category, and the labelled message now carries one
 * other triage label. While an Alfred write is pending, `appliedLabelId` is null, so the check
 * skips the thread. The check holds the thread lock, as the writer does, so it never reads a
 * write in progress.
 */

const CORRECTION_CONCURRENCY = 4;

export interface ApplyGmailLabelCorrectionsArgs {
  credentialId: string;
  userId: string;
  /** Each thread with a label change in the Gmail history, with the label ids that changed. */
  labelChanges: ReadonlyArray<{ threadId: string; labelIds: readonly string[] }>;
}

export interface ApplyGmailLabelCorrectionsResult {
  /** Threads with a changed triage label. */
  threadsChecked: number;
  /** Threads that got a correction. Each needs a relabel, as after a rail override. */
  corrected: Array<{ threadId: string; category: TriageCategory }>;
}

/** Find each relabel in Gmail and write it with the one correction write. Best effort per thread. */
export async function applyGmailLabelCorrections(
  args: ApplyGmailLabelCorrectionsArgs,
): Promise<ApplyGmailLabelCorrectionsResult> {
  // Non-prod writes no label (#278), so no row confirms a label there, and nothing can disagree.
  if (!gmailMailboxWritesEnabled() || args.labelChanges.length === 0) {
    return { threadsChecked: 0, corrected: [] };
  }

  const cred = await loadGoogleCredentialOrThrow(args.credentialId);

  if (cred.userId !== args.userId) {
    throw new Error(
      `[triage.correction] credential=${args.credentialId} belongs to user=${cred.userId}, not user=${args.userId}`,
    );
  }

  const labels = await ensureAlfredLabels(args.credentialId);
  const triageLabelIds = new Set(labels.allIds);

  const categoryByLabelId = new Map(
    typedEntries(labels.byCategory).map(([category, id]) => [id, category] as const),
  );

  const threadIds = [
    ...new Set(
      args.labelChanges
        .filter((change) => change.labelIds.some((id) => triageLabelIds.has(id)))
        .map((change) => change.threadId),
    ),
  ];

  const mailbox = gmailMailbox({ credentialId: args.credentialId });
  const corrected: ApplyGmailLabelCorrectionsResult["corrected"] = [];

  await mapConcurrent(threadIds, CORRECTION_CONCURRENCY, async (threadId) => {
    try {
      const category = await withTriageThreadLock(args.userId, threadId, async (tx) => {
        const rows = await tx
          .select({
            category: emailTriage.category,
            appliedLabelId: emailTriage.appliedLabelId,
            accountId: documents.accountId,
            messageId: documents.sourceId,
          })
          .from(emailTriage)
          .innerJoin(
            documents,
            and(eq(documents.id, emailTriage.documentId), eq(documents.userId, emailTriage.userId)),
          )
          .where(and(eq(emailTriage.userId, args.userId), eq(emailTriage.sourceThreadId, threadId)))
          .limit(1);

        const row = rows[0];

        // No row: triage never labelled the thread, and a correction needs a label to correct.
        if (!row || row.accountId !== cred.accountId) return null;

        // Alfred's write is confirmed only when the row records the label of its own category.
        if (!row.appliedLabelId || row.appliedLabelId !== labels.byCategory[row.category]) {
          return null;
        }

        // The labelled message only: a sibling can keep a stale label that a failed strip left.
        const live = await mailbox.getThreadMessageLabels({ threadId });
        const message = live.find((m) => m.id === row.messageId);

        if (!message) return null;

        const others = new Set(
          message.labelIds.flatMap((id) => {
            const labelCategory = categoryByLabelId.get(id);

            return labelCategory && labelCategory !== row.category ? [labelCategory] : [];
          }),
        );

        // A removed label with no new one is not a label; two new labels do not say which.
        if (others.size !== 1) {
          if (others.size > 1) {
            logger.warn(
              `[triage.correction] thread=${threadId} carries ${others.size} other triage labels; no correction`,
            );
          }

          return null;
        }

        const [next] = others;

        if (!next) return null;

        const { applied } = await writeTriageCorrection(tx, {
          userId: args.userId,
          sourceThreadId: threadId,
          category: next,
        });

        return applied ? next : null;
      });

      if (category) {
        corrected.push({ threadId, category });
        logger.info(`[triage.correction] thread=${threadId} corrected in Gmail to ${category}`);
      }
    } catch (err) {
      logger.warn({ err }, `[triage.correction] thread=${threadId} skipped`);
    }
  });

  return { threadsChecked: threadIds.length, corrected };
}
