import {
  publishDomainEvent,
  publishEvent,
  type EmailTriageClassifiedPayload,
} from "@alfred/assistant/triggers";
import { isQuotaOrBillingError } from "@alfred/ai";
import {
  documentAskReducer,
  gmailMessageLocatorSchema,
  selectPrimaryReconciledObject,
  type ReconciledObject,
} from "@alfred/assistant/connections";
import { settings, type FeatureFlags, type UserSettings } from "@alfred/assistant/settings";
import {
  describeCorrespondentHistory,
  loadMailFacts,
  readInstructionsInWords,
  readUserContextLine,
  type MailFacts,
} from "../knowledge";
import {
  resolvePaymentTodoFromReceipt,
  resolveTodosForGmailSource,
  suggestTodo,
} from "@alfred/assistant/tasks";
import {
  classifyEmail,
  classifyWithoutModel,
  type ClassifyAudit,
  type ClassifyEmailArgs,
  type TriageClassification,
} from "./classify";
import { senderExtractionEvent } from "./sender-extraction-event";
import { readLegacyDraftColdSender } from "./sender-relationship";
import { mayBeUnflaggedSentMail } from "./sent-mail";
import { triageOutOfScope, type TriageOutOfScope } from "./scope";
import {
  getDocumentAuthoredAt,
  getTriage,
  loadTriageContext,
  markGmailDocumentSent,
  upsertTriage,
  type TriageDocumentContext,
} from "./store";
import { reconcileThreadLabel } from "./tags";
import { getThreadState } from "./thread-state";
import { decideTriageTodo, type TriageTodoDecision } from "./todo-decision";
import { readSenderCorrections } from "./corrections";
import { assembleObservations, type Observations } from "./observations";
import { appendMailObjectLink, proposeMailObjectLinks } from "./object-links";
import type { StepContext, StepResult } from "@alfred/assistant/execution";
import {
  assertNever,
  documentAskProposalSchema,
  gmailTodoSources,
  isHttpError,
  isSentGmailMetadata,
  parseGmailDocumentMetadata,
  policyAuthority,
  TRIAGE_FALLBACK_MODEL,
  senderContextSchema,
  triageCategorySchema,
  type AccountPersona,
  type GmailDocumentMetadata,
  type TodoObjectRef,
  type TodoSource,
  type TriageCategory,
  type TriageModelVerdict,
  todoSourceKey,
  toMessage,
} from "@alfred/contracts";
import { gmailMailbox } from "@alfred/integrations/google";
import { logger, safeErrorDiagnostic } from "@alfred/logging";
import { triageRunReasonSchema } from "./workflow-input";
import { z } from "zod";

/**
 * Email triage workflow (ADR-0025): one `email_triage` row per (user, thread),
 * steps classify → apply-label → open-document-ask → close-loop-todos. A reply
 * re-runs it; user overrides stay pinned.
 */

/**
 * The run state, declared once. Never hand-write a copy: `Step.run` params are
 * bivariant and this recipe's state is never parsed, so a drifted twin goes unchecked.
 */
export const emailTriageStateSchema = z.object({
  documentId: z.string(),
  reason: triageRunReasonSchema.optional(),
  sourceThreadId: z.string().optional(),
  category: triageCategorySchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
  rationale: z.string().nullable().optional(),
  senderContext: senderContextSchema.optional(),
  force: z.boolean().optional(),
  /** Failed classify calls so far; indexes `CLASSIFY_RETRY_DELAYS_MS`. */
  classifyRetries: z.number().int().min(0).optional(),
  /** The run that owned the thread row when this run began to wait. Another owner ends the wait. */
  classifyWaitRowRunId: z.string().nullable().optional(),
  /** Whole-thread closure, read by `classify` on reply runs only, used by `close-loop-todos`. */
  userAlreadyReplied: z.boolean().optional(),
  /** The ask `classify` proposed for this message, opened by `open-document-ask`. */
  documentAsk: z
    .object({ source: gmailMessageLocatorSchema, proposal: documentAskProposalSchema })
    .optional(),
  /** Faulted opens so far; indexes `DOCUMENT_ASK_OPEN_RETRY_DELAYS_MS`. */
  documentAskOpenRetries: z.number().int().min(0).optional(),
});

export type EmailTriageOperationState = z.infer<typeof emailTriageStateSchema>;

/** Run-history sentence per skip reason. Without one, a skip reads as "Run completed." (#561). */
const CLASSIFY_SKIP_SUMMARIES = {
  "triage-disabled": "Skipped: email tagging and action items are both off",
  "document-not-found": "Skipped: the document was deleted before the run started",
  "missing-thread-id": "Skipped: the document carries no Gmail thread id",
  "source-message-not-found": "Skipped: the Gmail message no longer exists",
  "sent-document": "Skipped: the message is the user's own sent mail",
  "out-of-scope":
    "Skipped: triage does not label this mail (spam, outside the inbox, the Social, Promotions, or Forums tab, or mail to yourself)",
  "thread-already-tagged": "Skipped: the thread is tagged and this message is not newer",
  "superseded-while-waiting": "Skipped: another run judged the thread while this one waited",
} as const;

type ClassifySkipReason = keyof typeof CLASSIFY_SKIP_SUMMARIES;

/**
 * Defer delays for a failed classify call. The first three cover a short provider fault. The last
 * two cover an outage that a person must end, such as empty gateway credit, up to one night. Past
 * the last one, the default label stays.
 */
const CLASSIFY_RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  20 * 60_000,
  60 * 60_000,
  6 * 60 * 60_000,
] as const;

export async function runEmailTriageClassify<State extends EmailTriageOperationState>(
  ctx: StepContext<State>,
): Promise<StepResult<State, EmailTriageStepName>> {
  const skip = (
    reason: ClassifySkipReason,
    extra?: { category: TriageCategory } | { where: TriageOutOfScope },
  ): StepResult<State, EmailTriageStepName> => ({
    kind: "done",
    state: ctx.state,
    summary: CLASSIFY_SKIP_SUMMARIES[reason],
    output: { skipped: true, reason, ...extra },
  });

  // One bind for the step: the flags, the sender-kind switch, and the todo zone share one load.
  const userSettings = settings({ userId: ctx.userId });
  // Tagging gates the label, action items gate the todo. Both off: skip before any cost.
  const flags = await userSettings.flags();

  if (!flags.emailTagging && !flags.actionItems) {
    await ctx.log(`classify: skipped reason=triage-disabled (tagging + action-items off)`);

    return skip("triage-disabled");
  }

  const ctxData = await loadTriageContext(ctx.state.documentId, ctx.userId);

  if (!ctxData) {
    // Deleted between enqueue and run. Not an error.
    await ctx.log(`document gone: ${ctx.state.documentId}`);

    return skip("document-not-found");
  }

  const sourceThreadId = ctxData.document.sourceThreadId;

  if (!sourceThreadId) {
    // Gmail always sets one; a malformed ingest must not crash the worker.
    await ctx.log(`document missing sourceThreadId: ${ctx.state.documentId}`);

    return skip("missing-thread-id");
  }

  // Gmail can add `SENT` after our first insert, so check live when unsure (ADR-0051 #7).
  const sentStatus = await sentDocumentStatusAtClassifyTime(ctxData);

  if (sentStatus.kind === "missing") {
    await ctx.log(
      `classify: doc=${ctx.state.documentId} source message missing in Gmail — skipping`,
    );

    return skip("source-message-not-found");
  }

  if (sentStatus.kind === "sent") {
    if (sentStatus.source === "live") {
      await markGmailDocumentSent({
        userId: ctx.userId,
        documentId: ctx.state.documentId,
        liveLabelIds: sentStatus.labelIds,
      });
    }

    await ctx.log(
      `classify: doc=${ctx.state.documentId} is the user's own sent mail (${sentStatus.source}) — skipping (ADR-0051 #7)`,
    );

    return skip("sent-document");
  }

  // The prompt's mail input. The sender parse is the reader's, so triage parses the sender once.
  const mailFacts = (await loadMailFacts(ctx.userId, [ctx.state.documentId])).get(
    ctx.state.documentId,
  );

  if (!mailFacts) {
    await ctx.log(`mail facts gone: ${ctx.state.documentId}`);

    return skip("document-not-found");
  }

  const classifyRetries = ctx.state.classifyRetries ?? 0;
  let scopeFacts = mailFacts;

  // The stored labels are from ingest. A wait can last hours, so a retry asks Gmail again: the
  // source owns its state (theory principle 8).
  if (classifyRetries > 0) {
    const live = await readLiveLabels(ctx, ctxData);

    if (live.kind === "missing") return skip("source-message-not-found");

    if (live.kind === "read") scopeFacts = { ...mailFacts, labelIds: live.labelIds };
  }

  // Before any model call: the Gmail labels decide the scope (docs/theory/triage.md § What triage
  // tags). The briefing reads this mail and says where it is.
  const outOfScope = triageOutOfScope(scopeFacts);

  if (outOfScope) {
    await ctx.log(`classify: doc=${ctx.state.documentId} out of scope (${outOfScope}) — skipping`);

    return skip("out-of-scope", { where: outOfScope });
  }

  const senderContextResult = mailFacts.sender.parse;
  const senderContext = senderContextResult.context;

  const existing = await getTriage(ctx.userId, sourceThreadId);

  // Another run took the thread row while this one waited. That run judged newer evidence, or it
  // waits itself, so this one must not judge over it, also when it is forced.
  if (
    classifyRetries > 0 &&
    existing &&
    existing.runId !== (ctx.state.classifyWaitRowRunId ?? null)
  ) {
    await ctx.log(
      `classify: thread=${sourceThreadId} was judged by run=${existing.runId ?? "none"} during the wait — skipping`,
    );

    return skip("superseded-while-waiting", { category: existing.category });
  }

  // Skip a labelled thread only when this message is provably not newer
  // (re-delivered push, out-of-order ingest). Unknown order re-classifies:
  // missing a real reply costs more than an extra call.
  if (existing && existing.runId !== ctx.runId && existing.appliedLabelId && !ctx.state.force) {
    const incomingAuthoredAt = ctxData.document.authoredAt;

    const priorAuthoredAt = existing.documentId
      ? await getDocumentAuthoredAt(ctx.userId, existing.documentId)
      : null;

    // Date headers are per second, so an equal timestamp is not a duplicate
    // unless it is the same document.
    const isSameStoredDocument = existing.documentId === ctx.state.documentId;

    const provablyNotNewer =
      isSameStoredDocument ||
      (incomingAuthoredAt != null &&
        priorAuthoredAt != null &&
        incomingAuthoredAt.getTime() < priorAuthoredAt.getTime());

    if (provablyNotNewer) {
      await ctx.log(
        `classify: thread=${sourceThreadId} already tagged (${existing.category}); ` +
          `doc=${ctx.state.documentId} not newer than prior message — skipping re-process`,
      );

      return skip("thread-already-tagged", { category: existing.category });
    }
  }

  let classification: TriageClassification;
  let model: string;
  let audit: ClassifyAudit | null = null;
  let observations: Observations | null = null;
  // Null on the fallback path: no verdict.
  let modelVerdict: TriageModelVerdict | null = null;
  // Set when the model failed and a later attempt can still judge this mail.
  let retryAt: Date | null = null;
  // This run owns the row. Gates the side effects below on both paths (#157).
  let written = false;
  // The proactive draft gate still reads the old triage snapshot (ADR-0098).
  let draftSenderIsCold: boolean | null = null;
  // Before the row write on both paths, so the stored trace holds the facts the side effects use.
  let todo: TriageTodoDecision;

  // A verdict from THIS run is reused, so a re-entry does not re-bill the model. A fallback row is
  // not a verdict, so the model gets another call.
  const reusedExistingRow = Boolean(
    existing && existing.runId === ctx.runId && existing.model !== TRIAGE_FALLBACK_MODEL,
  );

  const decideTodo = () =>
    decideTriageTodo({
      userId: ctx.userId,
      settings: userSettings,
      sourceThreadId,
      reason: ctx.state.reason,
      classification,
      document: ctxData.document,
      actionItemsEnabled: flags.actionItems,
    });

  if (reusedExistingRow && existing) {
    classification = {
      category: existing.category,
      confidence: existing.confidence,
      rationale: existing.rationale ?? "",
      // Without these the reuse path dropped the minted todo (#157).
      todoSuggestion: existing.todoSuggestion ?? undefined,
      todoDecision: existing.todoDecision ?? undefined,
      documentAsk:
        existing.documentId === ctx.state.documentId
          ? (existing.documentAsk ?? undefined)
          : undefined,
    };
    model = existing.model;
    // A prior attempt may have written the row and died before the side effects (#157).
    written = true;
    draftSenderIsCold = existing.senderRelationshipIsCold ?? null;
    todo = await decideTodo();
    await ctx.log(`classify: reuse existing thread row category=${classification.category}`);
  } else {
    // Before the try, so the fallback path still has them for the trace.
    // The history read runs beside the gather: one batch read inside mail-facts, and the
    // legacy draft-cold read keeps the proactive draft gate's decision (ADR-0098).
    const [gathered, legacyDraftSenderIsCold] = await Promise.all([
      gatherObservations({
        userId: ctx.userId,
        settings: userSettings,
        documentId: ctx.state.documentId,
        sourceThreadId,
        document: ctxData.document,
        persona: ctxData.persona,
        mailFacts,
      }),
      readLegacyDraftColdSender({
        userId: ctx.userId,
        settings: userSettings,
        senderAddress: senderContextResult.senderAddress,
        effectiveAuthor: senderContext.effectiveAuthor,
      }),
    ]);

    observations = gathered.observations;
    draftSenderIsCold = legacyDraftSenderIsCold;

    try {
      const result = await classifyEmail({
        userId: ctx.userId,
        document: {
          id: ctxData.document.id,
          title: ctxData.document.title,
          content: ctxData.document.content,
          authoredAt: ctxData.document.authoredAt,
          metadata: ctxData.document.metadata,
        },
        mailFacts,
        observations,
        identity: ctxData.identity,
        runId: ctx.runId,
        stepId: "classify",
        idempotencyKey: ctx.idempotencyKey,
      });

      classification = result.classification;
      model = result.model;
      audit = result.audit;
      modelVerdict = result.modelVerdict;
    } catch (err) {
      // A low-confidence label beats none, so the row gets one at the first failure. Without it, the
      // readers give this message the verdict of an older message in the thread. The row never
      // teaches a prior: triage does not learn from its own labels (theory principle 5).
      const unjudged = classifyWithoutModel(ctxData.document, err);
      const delay = unjudged.settledByFloor ? undefined : CLASSIFY_RETRY_DELAYS_MS[classifyRetries];

      // A person must add credit; no retry clears this fault by itself.
      const billing = isQuotaOrBillingError(err);

      classification = unjudged.classification;
      model = TRIAGE_FALLBACK_MODEL;
      retryAt = delay === undefined ? null : new Date(Date.now() + delay);

      logger.warn(
        {
          classifyError: safeErrorDiagnostic(err),
          event: retryAt ? "triage_classify_retry" : "triage_classify_fallback",
          billing,
          runId: ctx.runId,
          documentId: ctx.state.documentId,
          failedCalls: classifyRetries + 1,
          retryAt,
        },
        retryAt
          ? "triage: classify failed; it tries again"
          : "triage: classify failed; no more retries",
      );
      await ctx.log(
        `classify failed (call ${classifyRetries + 1}), selected ${classification.category}, ` +
          `${retryAt ? `next try at ${retryAt.toISOString()}` : "no more retries"}: ${toMessage(err)}`,
      );
    }

    todo = await decideTodo();

    const decisionTrace = senderExtractionEvent({
      senderContextResult,
      senderCorrespondentHistory:
        mailFacts.sender.history && mailFacts.arrivedAt
          ? describeCorrespondentHistory(mailFacts.sender.history, mailFacts.arrivedAt.timezone)
          : null,
      observations,
      audit,
      classification,
      todoSuggested: todo.outcome.kind !== "none",
    });

    // `written` is false when a run for a newer message owns the row; then skip
    // the side effects. The trace commits in the same transaction as the row.
    const upserted = await upsertTriage({
      userId: ctx.userId,
      sourceThreadId,
      documentId: ctx.state.documentId,
      category: classification.category,
      confidence: classification.confidence,
      rationale: classification.rationale,
      documentAsk: classification.documentAsk ?? null,
      model,
      runId: ctx.runId,
      // So a same-run retry can re-mint the todo (#157).
      todoSuggestion: classification.todoSuggestion ?? null,
      todoDecision: classification.todoDecision ?? null,
      modelVerdict,
      // The reuse path has no observations, so it reads this from the row (#517 D1).
      senderRelationshipIsCold: draftSenderIsCold,
      decisionTrace: {
        stepId: "classify",
        attempt: ctx.attempt,
        kind: "triage.classification",
        trace: decisionTrace,
      },
      authoredAt: ctxData.document.authoredAt,
    });

    written = upserted.written;

    if (upserted.written) ctx.trace("triage.classification", decisionTrace);

    // The default label is in the row, so the rail and the briefing see the mail. The Gmail label,
    // the links, and the `classified` event wait for the verdict: each is keyed per run or per
    // message, so an early one would block the real one.
    if (retryAt) {
      if (written) await publishInboxUpdated(ctx);

      return {
        kind: "defer",
        state: {
          ...ctx.state,
          classifyRetries: classifyRetries + 1,
          classifyWaitRowRunId: upserted.row.runId,
        },
        retryAt,
        reason: "retry_scheduled",
      };
    }

    // The last call of a forced run failed, and this mail already had a verdict. That verdict
    // stands, so the run state and the links must carry it, not the default label.
    if (
      model === TRIAGE_FALLBACK_MODEL &&
      !written &&
      upserted.row.documentId === ctx.state.documentId
    ) {
      const { category, confidence, rationale } = upserted.row;
      classification = { category, confidence, rationale: rationale ?? "" };
    }
  }

  // Side effects run on both paths (#157). Each is idempotent, so a re-entry is safe.
  // The document ask is not one of them: it travels in run state to `open-document-ask`.

  // The things this mail is about (ADR-0120 decision 3). It runs on each mail that reaches a
  // verdict, also when a run for a newer message owns the thread row: the link is per message, and
  // `classification.category` is the verdict for this message on both paths. Both halves are
  // non-fatal. A failed resolve loses the link and the todo object ref. A failed append loses only
  // the link, because the todo ref reads the resolution in memory. The backfill rewrites a lost link.
  // A failed classify stores `DEFAULT_TRIAGE_CATEGORY` (`fyi`). It is not a priority category, so
  // a fallback puts no thing in the slice 2 verify set, unless the security check made it `urgent`.
  const links = await proposeMailObjectLinks({
    document: ctxData.document,
    sender: ctxData.document.metadata.from ?? null,
    category: classification.category,
  }).catch(async (err: unknown) => {
    await ctx.log(`object links: resolve failed (non-fatal): ${toMessage(err)}`);

    return null;
  });

  if (links?.status === "link") {
    try {
      const status = await appendMailObjectLink(links.row);
      await ctx.log(`object links: ${status} resolved=${links.resolved.length}`);
    } catch (err) {
      await ctx.log(`object links: write failed (non-fatal): ${toMessage(err)}`);
    }
  } else if (links?.status === "no_sender") {
    await ctx.log(`object links: no_sender resolved=${links.resolved.length}`);
  }

  if (written) await publishInboxUpdated(ctx);

  // ADR-0098: consumers decide from this snapshot, so triage imports none of them.
  // Best-effort: a failure is logged, not thrown.
  if (written) {
    // `satisfies`, not an annotation: a wrong field fails at this literal,
    // and the literal keeps its narrow type.
    const todoDecision = classification.todoDecision;

    const payload = {
      triage: {
        documentId: ctx.state.documentId,
        sourceThreadId,
        triageRunId: ctx.runId,
        category: classification.category,
        confidence: classification.confidence,
        model,
        todoDecision: todoDecision
          ? { outcome: todoDecision.outcome, note: todoDecision.note ?? null }
          : null,
        senderRelationshipIsCold: draftSenderIsCold,
      },
      triageStep: { runId: ctx.runId, stepId: "classify", attempt: ctx.attempt },
      triageReason: ctx.state.reason ?? null,
      sender: {
        address: senderContextResult.senderAddress,
        effectiveAuthor: senderContext.effectiveAuthor,
      },
      mailbox: {
        accountId: ctxData.document.accountId,
        address: ctxData.identity.mailboxAddress,
      },
      thread: {
        inboundAuthoredAt: ctxData.document.authoredAt?.toISOString() ?? null,
        lastUserReplyAt: observations?.thread.lastUserReplyAt?.toISOString() ?? null,
        newestDirection: observations?.thread.newestDirection ?? null,
      },
    } satisfies EmailTriageClassifiedPayload;

    try {
      await publishDomainEvent({
        userId: ctx.userId,
        source: "email-triage",
        type: "classified",
        eventId: `${sourceThreadId}:${ctx.state.documentId}:${ctx.runId}`,
        payload,
      });
    } catch (err) {
      await ctx.log(`email-triage.classified publish failed: ${toMessage(err)}`);
    }
  }

  // Unknown closure mints the todo and makes `close-loop-todos` a no-op.
  if (todo.closure.kind === "read_failed") {
    await ctx.log(
      `close-loop-todos: thread closure read failed for ${sourceThreadId} (treating as not-replied)`,
    );
  }

  // Rail todo (ADR-0050). `alfred.todos.suggest` merges on source overlap, so a re-run
  // does not duplicate. A failure is non-fatal: the label and row are the contract.
  if (written && todo.outcome.kind === "suppressed") {
    const { suppression } = todo.outcome;

    switch (suppression.kind) {
      case "gate":
        await ctx.log(`alfred.todos.suggest: suppressed reason=${suppression.reason}`);
        break;

      case "action_items_off":
        // No log line: the user turned action items off.
        break;
      default:
        assertNever(suppression, "todo suppression");
    }
  } else if (written && todo.outcome.kind === "mint") {
    const { todo: suggestion } = todo.outcome;
    const sender = ctxData.document.metadata.from ?? null;

    // The link proposal resolved the mail. A failed resolve loses only the object ref; the thread
    // and loop refs still merge.
    const object = todoObjectOf(
      links === null || links.status === "no_link" ? undefined : links.resolved,
    );

    try {
      // The object and `loop` refs fold a thing that re-notifies on new threads into one todo
      // (#355, ADR-0092 A1).
      const sources = gmailTodoSources({
        threadId: sourceThreadId,
        subject: ctxData.document.title,
        sender,
        object,
      });

      const suggested = await suggestTodo({
        userId: ctx.userId,
        // No tool call: the step key names the action inside the run.
        attribution: {
          actor: "agent",
          runId: ctx.runId,
          toolCallId: ctx.idempotencyKey,
          ...policyAuthority("triage.todo_gate"),
          cause: "suggested",
        },
        name: suggestion.name,
        assist: suggestion.assist,
        sources,
      });

      await ctx.log(
        `alfred.todos.suggest: ${suggested.status} todo=${suggested.todoId} category=${classification.category}` +
          (object ? ` ${objectLogField(object, sources)}` : ""),
      );
    } catch (err) {
      await ctx.log(`alfred.todos.suggest failed (non-fatal): ${toMessage(err)}`);
    }
  }

  await ctx.log(
    `classify: doc=${ctx.state.documentId} thread=${sourceThreadId} ` +
      `category=${classification.category} ` +
      `confidence=${classification.confidence.toFixed(2)} model=${model}`,
  );

  return {
    kind: "next",
    state: {
      ...ctx.state,
      sourceThreadId,
      category: classification.category,
      confidence: classification.confidence,
      rationale: classification.rationale,
      senderContext,
      // Reused by `close-loop-todos`; a second read could see a newer inbound.
      userAlreadyReplied: todo.closure.kind === "read" && todo.closure.userAlreadyReplied,
      // Not gated on `written`: an older ask that loses the row race is still an ask.
      // Set on every path, so a stale ask cannot survive into this run.
      documentAsk:
        classification.documentAsk && ctxData.document.accountId
          ? {
              source: {
                accountId: ctxData.document.accountId,
                messageId: ctxData.document.sourceId,
              },
              proposal: classification.documentAsk,
            }
          : undefined,
      documentAskOpenRetries: 0,
    },
    nextStep: EMAIL_TRIAGE_EDGES.classify,
  };
}

/** Best-effort and outside the row transaction. The 5-minute rail poll recovers a lost frame. */
async function publishInboxUpdated(ctx: StepContext<EmailTriageOperationState>): Promise<void> {
  try {
    await publishEvent({
      untransacted: true,
      userId: ctx.userId,
      kind: "inbox.updated",
      payload: { reason: "triaged", count: 1 },
    });
  } catch (err) {
    await ctx.log(`inbox.updated publish failed: ${toMessage(err)}`);
  }
}

type LiveLabels =
  | { kind: "read"; labelIds: string[] }
  | { kind: "missing" }
  | { kind: "read_failed" };

/** The Gmail labels now. A failed read is not a reason to lose the retry: the stored labels apply. */
async function readLiveLabels(
  ctx: StepContext<EmailTriageOperationState>,
  ctxData: TriageDocumentContext,
): Promise<LiveLabels> {
  try {
    const message = await gmailMailbox({ credentialId: ctxData.credentialId }).getMessage({
      id: ctxData.document.sourceId,
      format: "minimal",
    });

    return { kind: "read", labelIds: message.labelIds ?? [] };
  } catch (err) {
    if (isHttpError(err) && err.status === 404) return { kind: "missing" };
    await ctx.log(`classify: live label read failed; stored labels apply: ${toMessage(err)}`);

    return { kind: "read_failed" };
  }
}

/**
 * After the label: on a reply run where the user's message is newest, dismiss
 * this thread's unpromoted `suggested` todos (ADR-0050). Promoted `open` todos stay.
 * Reads the closure fact, never the category, because the model can miss rule 18.
 * Best-effort: a failure is logged and never touches the label.
 */
export async function runEmailTriageCloseLoopTodos<State extends EmailTriageOperationState>(
  ctx: StepContext<State>,
): Promise<StepResult<State, EmailTriageStepName>> {
  const sourceThreadId = ctx.state.sourceThreadId;

  if (!sourceThreadId) {
    throw new Error(
      "[email-triage] close-loop-todos entered without sourceThreadId; classify step did not commit",
    );
  }

  // No output keys, but the history row needs a `summary` or it reads "Run completed."
  const summarize = (tail?: string): string => {
    const category = ctx.state.category;

    const confidence =
      ctx.state.confidence !== undefined ? ` (confidence ${ctx.state.confidence.toFixed(2)})` : "";

    const head = category
      ? `Triaged as ${category}${confidence}`
      : `Triaged thread ${sourceThreadId}`;

    return tail ? `${head}; ${tail}` : head;
  };

  const done = (summaryTail?: string): StepResult<State, EmailTriageStepName> => ({
    kind: "done",
    state: ctx.state,
    summary: summarize(summaryTail),
  });

  // Two closers: a user reply, and a receipt. A receipt often lands on a
  // new thread, so it cannot sit behind the reply gate.
  const isReceiptTriage = ctx.state.category === "receipt";

  if (ctx.state.reason !== "reply" && !isReceiptTriage) return done();

  // Best-effort from here, flag read included. The label already landed (#1168).
  try {
    // Same flag as the mint: with action items off, leave rail rows alone.
    const flags = await settings({ userId: ctx.userId }).flags();

    if (!flags.actionItems) {
      await ctx.log(
        `close-loop-todos: thread=${sourceThreadId} — no retraction (action-items disabled)`,
      );

      return done("retraction skipped (action-items disabled)");
    }

    let dismissed = 0;
    const summaryParts: string[] = [];

    if (ctx.state.reason === "reply") {
      if (!ctx.state.userAlreadyReplied) {
        await ctx.log(
          `close-loop-todos: thread=${sourceThreadId} — no retraction (classify read no user reply)`,
        );

        summaryParts.push("reply re-eval, no open suggestion to close");
      } else {
        const resolved = await resolveTodosForGmailSource(
          {
            userId: ctx.userId,
            sourceThreadId,
            // Never `open`: the user accepted it, and a holding reply is not closure.
            statuses: ["suggested"],
          },
          { actor: "system", ...policyAuthority("todo.reply_retraction"), cause: "reply_detected" },
        );

        await ctx.log(
          `close-loop-todos: thread=${sourceThreadId} newest=sent reason=${resolved.auditReason ?? "unknown"} ` +
            `status=${resolved.status} dismissed=${resolved.ok ? resolved.dismissedCount : 0}`,
        );

        dismissed += resolved.ok ? resolved.dismissedCount : 0;
        summaryParts.push(
          dismissed > 0
            ? `reply re-eval, closed ${dismissed} suggestion${dismissed === 1 ? "" : "s"}`
            : "reply re-eval, no open suggestion to close",
        );
      }
    }

    if (isReceiptTriage) {
      const payment = await resolvePaymentTodoFromReceipt({
        userId: ctx.userId,
        receiptDocumentId: ctx.state.documentId,
      });

      await ctx.log(
        `close-loop-todos: payment receipt=${ctx.state.documentId} ` +
          `status=${payment.status}${payment.status === "dismissed" ? ` dismissed=${payment.todoIds.length}` : ""}`,
      );

      if (payment.status === "dismissed") {
        dismissed += payment.todoIds.length;
        summaryParts.push(
          `payment receipt, closed ${payment.todoIds.length} todo${payment.todoIds.length === 1 ? "" : "s"}`,
        );
      } else if (payment.status === "ambiguous") {
        summaryParts.push("payment receipt, matching payment is ambiguous; kept todo live");
      }
    }

    return done(summaryParts.join("; "));
  } catch (err) {
    await ctx.log(`close-loop-todos failed (non-fatal): ${toMessage(err)}`);

    return done("retraction failed (non-fatal)");
  }
}

export async function runEmailTriageApplyLabel<State extends EmailTriageOperationState>(
  ctx: StepContext<State>,
): Promise<StepResult<State, EmailTriageStepName>> {
  const category = ctx.state.category;
  const sourceThreadId = ctx.state.sourceThreadId;

  if (!category || !sourceThreadId) {
    throw new Error(
      "[email-triage] apply-label entered without category/sourceThreadId; classify step did not commit",
    );
  }

  // Every path forwards to the next step (#1168). A fault must not throw:
  // that ends the run before the retraction. `applied_label_id` stays NULL, so the
  // next inbound re-labels.
  let flags: FeatureFlags;

  try {
    flags = await settings({ userId: ctx.userId }).flags();
  } catch (err) {
    await ctx.log(`apply-label failed (non-fatal): ${toMessage(err)}`);

    return {
      kind: "next",
      state: { ...ctx.state },
      nextStep: EMAIL_TRIAGE_EDGES["apply-label"],
    };
  }

  if (!flags.emailTagging) {
    await ctx.log(`apply-label: skipped reason=tagging-disabled`);

    return {
      kind: "next",
      state: { ...ctx.state },
      nextStep: EMAIL_TRIAGE_EDGES["apply-label"],
    };
  }

  let outcome: Awaited<ReturnType<typeof reconcileThreadLabel>>;

  try {
    outcome = await reconcileThreadLabel({
      userId: ctx.userId,
      sourceThreadId,
      fallbackDocumentId: ctx.state.documentId,
    });
  } catch (err) {
    await ctx.log(`apply-label failed (non-fatal): ${toMessage(err)}`);

    return {
      kind: "next",
      state: { ...ctx.state },
      nextStep: EMAIL_TRIAGE_EDGES["apply-label"],
    };
  }

  if (!outcome.applied) {
    await ctx.log(`apply-label: skipped reason=${outcome.reason}`);

    return {
      kind: "next",
      state: { ...ctx.state },
      nextStep: EMAIL_TRIAGE_EDGES["apply-label"],
    };
  }

  await ctx.log(
    `apply-label: doc=${ctx.state.documentId} canonical=${outcome.targetDocId} ` +
      `thread=${sourceThreadId} applied=${outcome.category} (${outcome.appliedLabelId}) ` +
      `removed=${outcome.removedLabelIds.length} ` +
      `siblingsStripped=${outcome.strippedSiblings.length}/${outcome.siblingCount}`,
  );

  return {
    kind: "next",
    state: { ...ctx.state },
    nextStep: EMAIL_TRIAGE_EDGES["apply-label"],
  };
}

/** Defer delays for a faulted open. Past the last one the ask is logged as lost. */
const DOCUMENT_ASK_OPEN_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

/**
 * Opens the ask `classify` proposed. A fault must not throw: that fails the run
 * terminally and `close-loop-todos` never runs. It defers on the bounded schedule
 * instead. `classify` is the only caller of `open`, so a lost ask stays lost.
 */
export async function runEmailTriageOpenDocumentAsk<State extends EmailTriageOperationState>(
  ctx: StepContext<State>,
): Promise<StepResult<State, EmailTriageStepName>> {
  const next: StepResult<State, EmailTriageStepName> = {
    kind: "next",
    state: { ...ctx.state },
    nextStep: EMAIL_TRIAGE_EDGES["open-document-ask"],
  };

  const documentAsk = ctx.state.documentAsk;

  if (!documentAsk) return next;

  try {
    // Idempotent per source message, so a deferred re-entry is safe.
    const opened = await documentAskReducer.open({
      userId: ctx.userId,
      source: documentAsk.source,
      proposal: documentAsk.proposal,
      observedAt: new Date(),
    });

    if (opened.kind === "noop") await ctx.log(`document_ask: open noop reason=${opened.reason}`);

    return next;
  } catch (err) {
    const retries = ctx.state.documentAskOpenRetries ?? 0;
    const delay = DOCUMENT_ASK_OPEN_RETRY_DELAYS_MS[retries];
    // Bounded for readability; `ctx.log` applies the hard cap.
    const reason = toMessage(err).slice(0, 500);

    if (delay === undefined) {
      // The progress row is reaped after 7 days, so the loss also goes to the process log.
      logger.warn(
        {
          openError: safeErrorDiagnostic(err),
          event: "triage_document_ask_lost",
          runId: ctx.runId,
          sourceMessageId: documentAsk.source.messageId,
          retries,
        },
        "triage: document ask lost after retries",
      );
      await ctx.log(`document_ask: open failed after ${retries} retries; ask lost: ${reason}`);

      return next;
    }

    await ctx.log(`document_ask: open failed (retry ${retries + 1}): ${reason}`);

    return {
      kind: "defer",
      state: { ...ctx.state, documentAskOpenRetries: retries + 1 },
      retryAt: new Date(Date.now() + delay),
      reason: "retry_scheduled",
    };
  }
}

type SentDocumentStatus =
  | { kind: "not-sent" }
  | { kind: "missing" }
  | { kind: "sent"; source: "stored" }
  | { kind: "sent"; source: "live"; labelIds: readonly string[] };

/**
 * Checks Gmail live only when the stored row is ambiguous (#439). So a mail
 * deleted after ingest usually wastes one classify instead of a clean `missing`
 * skip; apply-label then handles the 404 (#277).
 */
async function sentDocumentStatusAtClassifyTime(
  ctxData: TriageDocumentContext,
): Promise<SentDocumentStatus> {
  if (isSentGmailMetadata(ctxData.document.metadata)) return { kind: "sent", source: "stored" };

  const ambiguous = mayBeUnflaggedSentMail({
    fromHeader: ctxData.document.metadata.from ?? null,
    // Never `identity.email`: it falls back to the primary email and breaks secondary mailboxes.
    mailboxAddress: ctxData.identity.mailboxAddress,
  });

  if (!ambiguous) return { kind: "not-sent" };

  try {
    const message = await gmailMailbox({ credentialId: ctxData.credentialId }).getMessage({
      id: ctxData.document.sourceId,
      format: "minimal",
    });

    const labelIds = message.labelIds ?? [];

    return isSentGmailMetadata(parseGmailDocumentMetadata({ labelIds }))
      ? { kind: "sent", source: "live", labelIds }
      : { kind: "not-sent" };
  } catch (err) {
    if (isHttpError(err) && err.status === 404) return { kind: "missing" };
    throw err;
  }
}

/**
 * A todo ref merges live todos and suppresses a resolved one for 30 days, so only a hard edge may
 * give one. A `prefix` is a guess from a short sha, and a `nomination` never closes an ask.
 */
const TODO_REF_MATCHES = {
  exact: true,
  identity: true,
  prefix: false,
  nomination: false,
} satisfies Record<ReconciledObject<"about">["key"]["match"], boolean>;

/** Names the resolved object, and says so when its kind gave the todo no ref (`todoIdentity`). */
function objectLogField(object: TodoObjectRef, sources: readonly TodoSource[]): string {
  const key = todoSourceKey({
    provider: object.provider,
    kind: object.kind,
    id: object.externalId,
  });

  const carried = sources.some((source) => todoSourceKey(source) === key);

  return `object=${object.provider}:${object.kind}:${object.externalId}${carried ? "" : " (no ref)"}`;
}

/**
 * The `integration_objects` row this mail is about (ADR-0092 A1), from the resolution that the
 * link proposal made with the briefing's `about` reading. `null` when the mail names no stored
 * object by a hard edge.
 */
function todoObjectOf(
  resolved: readonly ReconciledObject<"about">[] | undefined,
): TodoObjectRef | null {
  const primary = selectPrimaryReconciledObject(resolved);

  if (!primary || !TODO_REF_MATCHES[primary.key.match]) return null;

  const { state } = primary;

  return {
    provider: state.vocabulary,
    kind: state.kind,
    externalId: state.externalId,
    url: state.url,
  };
}

/** The classify input of one stored mail, and the mailbox it came from. */
export interface StoredTriageClassifyInput {
  input: Pick<ClassifyEmailArgs, "userId" | "identity" | "document" | "mailFacts" | "observations">;
  accountId: string | null;
}

/**
 * The classify input of one stored mail, built as the classify step builds it: the context
 * load, the mail facts, and the observation gather. It reads only and calls no model. A dry
 * run or a replay calls it, so it classifies the same input as the live step. Null when the
 * document or its thread is gone.
 */
export async function loadStoredTriageClassifyInput(args: {
  userId: string;
  documentId: string;
}): Promise<StoredTriageClassifyInput | null> {
  const ctxData = await loadTriageContext(args.documentId, args.userId);
  const sourceThreadId = ctxData?.document.sourceThreadId;

  if (!ctxData || !sourceThreadId) return null;

  const { document } = ctxData;
  const mailFacts = (await loadMailFacts(args.userId, [args.documentId])).get(args.documentId);

  if (!mailFacts) return null;

  // One bind: the observation gather shares its settings load.
  const userSettings = settings({ userId: args.userId });

  const { observations } = await gatherObservations({
    userId: args.userId,
    settings: userSettings,
    documentId: args.documentId,
    sourceThreadId,
    document,
    persona: ctxData.persona,
    mailFacts,
  });

  return {
    input: {
      userId: args.userId,
      identity: ctxData.identity,
      document: {
        id: document.id,
        title: document.title,
        content: document.content,
        authoredAt: document.authoredAt,
        metadata: document.metadata,
      },
      mailFacts,
      observations,
    },
    accountId: document.accountId,
  };
}

export interface GatheredObservations {
  observations: Observations;
}

/**
 * The IO for `assembleObservations` (ADR-0051 §4a). Every read is best-effort.
 * Dry-run scripts call this too, so a replay sees the facts the live classify sees.
 */
export async function gatherObservations(args: {
  userId: string;
  /** The same user's bind. The live classify passes its step bind. */
  settings: UserSettings;
  documentId: string;
  sourceThreadId: string;
  /**
   * `accountId` is the mailbox of the mail. Only the instructions for it, or for every mailbox,
   * go to the model.
   */
  document: {
    accountId: string;
    title: string | null;
    content: string;
    metadata: GmailDocumentMetadata;
  };
  persona: AccountPersona | null;
  /** The sender parse and the labels come from here. */
  mailFacts: MailFacts;
}): Promise<GatheredObservations> {
  const meta = args.document.metadata;
  const { labelIds } = args.mailFacts;

  const [thread, standingInstructions, senderCorrections, userContext] = await Promise.all([
    getThreadState({
      userId: args.userId,
      sourceThreadId: args.sourceThreadId,
      excludeDocumentId: args.documentId,
    }).catch(() => ({
      lastUserReplyAt: null,
      newestDirection: null,
      messageCount: 0,
      recentMessages: [],
    })),
    // Every active instruction in the user's words (slice 4a), for every mailbox or for the
    // mailbox of this mail. A blip reads as `read_failed`, so the trace can tell none from unknown.
    readInstructionsInWords(args.userId, { forAccountId: args.document.accountId }),
    // The user's own labels on mail from this sender (slice 5). Never Alfred's labels.
    readSenderCorrections(args.userId, args.mailFacts.sender.address),
    // Cold-start prior (ADR-0050 D1). One point read, never a memory search (#435).
    // A flag, because null alone cannot tell a failure from no chunk.
    readUserContextLine(args.userId)
      .then((line) => ({ line, readFailed: false }))
      .catch(() => ({ line: null, readFailed: true })),
  ]);

  const signalText = [
    meta.from,
    meta.to,
    meta.cc,
    meta.snippet,
    args.document.title,
    args.document.content,
    ...labelIds,
  ]
    .filter(Boolean)
    .join("\n");

  const observations = assembleObservations({
    persona: args.persona,
    thread,
    standingInstructions,
    senderCorrections,
    userContext: userContext.line,
    userContextReadFailed: userContext.readFailed,
    labelIds,
    signalText,
  });

  return { observations };
}

/** The step set. The order lives in `EMAIL_TRIAGE_EDGES`, not in this key order. */
export const emailTriageSteps = {
  classify: { id: "classify", run: runEmailTriageClassify },
  "apply-label": { id: "apply-label", run: runEmailTriageApplyLabel },
  "open-document-ask": { id: "open-document-ask", run: runEmailTriageOpenDocumentAsk },
  "close-loop-todos": { id: "close-loop-todos", run: runEmailTriageCloseLoopTodos },
} as const;

export type EmailTriageStepName = keyof typeof emailTriageSteps;

/** Entry step and edges. `null` ends the run. To reorder the pipeline, edit only this table. */
export const EMAIL_TRIAGE_INITIAL_STEP = "classify" satisfies EmailTriageStepName;

export const EMAIL_TRIAGE_EDGES = {
  classify: "apply-label",
  // The ask opens after the label, so an ask fault cannot delay or remove the label.
  // It opens before `close-loop-todos`, which ends the run and owns the summary.
  "apply-label": "open-document-ask",
  "open-document-ask": "close-loop-todos",
  "close-loop-todos": null,
} as const satisfies Record<EmailTriageStepName, EmailTriageStepName | null>;
