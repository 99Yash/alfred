import { isHttpError, mapConcurrent, typedEntries, type TriageCategory } from "@alfred/contracts";
import { emailTriage, documents } from "@alfred/db/schemas";
import { gmailMailboxWritesEnabled } from "@alfred/env/server";
import { ensureAlfredLabels, gmailMailbox } from "@alfred/integrations/google";
import { logger } from "@alfred/logging";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
// Top-level `import type`: the request shape is owned by the ingestion port's zod schema.
import type { GmailLabelCorrectionsRequest } from "@alfred/assistant/connections/ingestion";
import { readPossiblyDeliveredMcpCallArguments } from "@alfred/assistant/tool-runtime/mcp";
import { loadGoogleCredentialOrThrow } from "./gmail-reconcile";
import { withTriageThreadLock, writeTriageCorrection } from "./store";

/**
 * A relabel in Gmail is a correction (`docs/theory/triage.md`, Corrections; triage-theory-v1
 * slice 5). The Gmail history names the threads whose labels changed. It does not say who changed
 * them, and Alfred's own label writes appear in it too.
 *
 * So no history event is a correction by itself. Principle 5: only what the user did is evidence.
 * Alfred writes a label in two ways, and the check skips both:
 *
 * - {@link reconcileThreadLabel}, the background label writer, converges Gmail to the row's
 *   category and then records the label on `appliedLabelId`. A correction is a live disagreement
 *   with that confirmed write: the row's `appliedLabelId` is the label of its own category, and
 *   the labelled message now carries one other triage label. While a write is pending,
 *   `appliedLabelId` is null, so the check skips the thread. The check holds the thread lock, as
 *   the writer does, so it never reads a write in progress.
 * - The chat agent's Gmail MCP label tools (ADR-0126) do not know the triage labels. The MCP
 *   ledger (`mcp_invocation` and its staging row) keeps each call with its arguments. When a call
 *   that can have reached Gmail since the row's last verdict names this thread or the labelled
 *   message and a triage label, the change is Alfred's, and the check skips the thread.
 */

const CORRECTION_CONCURRENCY = 4;

/** The Gmail MCP tools that add or remove a label (gmailmcp.googleapis.com, ADR-0126). */
const GMAIL_MCP_LABEL_TOOLS = [
  "label_thread",
  "unlabel_thread",
  "label_message",
  "unlabel_message",
] as const;

/** The arguments of a Gmail MCP label tool: a thread or a message, and label ids (not names). */
const gmailMcpLabelArgumentsSchema = z.object({
  threadId: z.string().optional(),
  messageId: z.string().optional(),
  labelIds: z.array(z.string()),
});

/** An Alfred MCP label write that names this thread or this message, and a triage label. */
function isAlfredMcpLabelWrite(
  args: unknown,
  target: { threadId: string; messageId: string },
  triageLabelIds: ReadonlySet<string>,
): boolean {
  const parsed = gmailMcpLabelArgumentsSchema.safeParse(args);

  if (!parsed.success) return false;

  const { threadId, messageId, labelIds } = parsed.data;
  const namesTarget = threadId === target.threadId || messageId === target.messageId;

  return namesTarget && labelIds.some((id) => triageLabelIds.has(id));
}

export interface ApplyGmailLabelCorrectionsResult {
  /** Threads with a changed triage label. */
  threadsChecked: number;
  /** Threads that got a correction. Each needs a relabel, as after a rail override. */
  corrected: Array<{ threadId: string; category: TriageCategory }>;
  /**
   * Threads whose check failed with an error that a retry can clear. The caller must hold the
   * label cursor, so the next poll checks them again. A check that runs again is safe: a
   * corrected row has a null `appliedLabelId` until the relabel job confirms its label.
   */
  failed: string[];
}

/**
 * The thread is gone (404), or Gmail rejects the request itself (400, 413, 422). A retry cannot
 * clear it, so a held cursor would stop every later correction. The thread is logged and skipped.
 */
function isPermanentThreadFailure(err: unknown): boolean {
  return isHttpError(err) && (err.status === 404 || err.perInputPermanent);
}

/** Find each relabel in Gmail and write it with the one correction write. */
export async function applyGmailLabelCorrections(
  args: GmailLabelCorrectionsRequest,
): Promise<ApplyGmailLabelCorrectionsResult> {
  // Non-prod writes no label (#278), so no row confirms a label there, and nothing can disagree.
  if (!gmailMailboxWritesEnabled() || args.labelChanges.length === 0) {
    return { threadsChecked: 0, corrected: [], failed: [] };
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
        .filter((change) =>
          [...change.addedLabelIds, ...change.removedLabelIds].some((id) => triageLabelIds.has(id)),
        )
        .map((change) => change.threadId),
    ),
  ];

  const mailbox = gmailMailbox({ credentialId: args.credentialId });
  const corrected: ApplyGmailLabelCorrectionsResult["corrected"] = [];
  const failed: string[] = [];

  await mapConcurrent(threadIds, CORRECTION_CONCURRENCY, async (threadId) => {
    try {
      const category = await withTriageThreadLock(args.userId, threadId, async (tx) => {
        const rows = await tx
          .select({
            category: emailTriage.category,
            appliedLabelId: emailTriage.appliedLabelId,
            accountId: documents.accountId,
            messageId: documents.sourceId,
            classifiedAt: emailTriage.classifiedAt,
            overriddenAt: emailTriage.overriddenAt,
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

        // A chat MCP label write since the last verdict is Alfred's change, not the user's.
        const since =
          row.overriddenAt && row.overriddenAt > row.classifiedAt
            ? row.overriddenAt
            : row.classifiedAt;

        const mcpCalls = await readPossiblyDeliveredMcpCallArguments(
          { userId: args.userId, remoteNames: GMAIL_MCP_LABEL_TOOLS, since },
          tx,
        );

        const target = { threadId, messageId: row.messageId };

        if (mcpCalls.some((call) => isAlfredMcpLabelWrite(call, target, triageLabelIds))) {
          logger.info(`[triage.correction] thread=${threadId} skipped: an Alfred MCP label write`);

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
      if (isPermanentThreadFailure(err)) {
        logger.warn({ err }, `[triage.correction] thread=${threadId} skipped: permanent failure`);

        return;
      }

      failed.push(threadId);
      logger.warn({ err }, `[triage.correction] thread=${threadId} failed; the cursor holds`);
    }
  });

  return { threadsChecked: threadIds.length, corrected, failed };
}
