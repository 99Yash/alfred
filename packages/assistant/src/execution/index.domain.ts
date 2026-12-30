import { agentQueue } from "./queue";
import { registerRecipe } from "./registry";
import { getRun } from "./run-summary";
import {
  cancelRun,
  cancelRunInTx,
  persistChatTurnRunInTx,
  redeliverRun,
  replayRun,
  wakeRun,
  startRun,
  startRunInTx,
} from "./service";
import { subAgentJoinWakeWorker } from "./sub-agent-join-wake-worker";
import { verifyMeteringModels } from "./verify-models";
import { agentWorker } from "./worker";

export {
  registerRecipe,
  startRun,
  startRunInTx,
  getRun,
  wakeRun,
  cancelRun,
  cancelRunInTx,
  agentWorker,
  subAgentJoinWakeWorker,
  verifyMeteringModels,
};

export {
  getWorkflow,
  isUserVisibleWorkflow,
  listResumeOnlyWorkflows,
  listSeededWorkflows,
} from "./registry";

// A module that starts runs from its own event selects the built-in revision with the occurrence.
export { publishedBuiltinRevisionId } from "./resolve-workflow";

export { normalizeDecisionTraceKey } from "./decision-traces";

// `automation`'s history reader reuses this projection, so a frozen and a live receipt read the
// same (#561).
export {
  EFFECT_RECEIPT_CAP,
  effectReceiptColumns,
  toEffectReceipt,
  type EffectReceiptSource,
} from "./run-outcome";

// `createRun` and `enqueueRun` stay private, so no outside caller can persist a run without
// delivering it.
export { persistChatTurnRunInTx, redeliverRun, replayRun };

// Scripts close it; the runtime closes it through `agentWorker`.
export { agentQueue };

export type { RunStatus, WakeCondition } from "@alfred/contracts";

export type { Step, StepContext, StepResult, Workflow, WorkflowInput } from "./registry";

export type { SignalArgs } from "./service";

// Runtime helpers for the `chat` recipe. Execution never imports `chat`.
export {
  CHARS_PER_TOKEN,
  compactTranscript,
  compactWithRetry,
  estimateSerializedTokens,
  estimateTranscriptTokens,
} from "./run-compaction";

export {
  foldToolSurfaceState,
  systemToolKernel,
  toolRuntimeForRun,
  toolSurfaceStateFields,
} from "./tool-surface";

export type { ToolRunIdentity } from "./tool-surface";

export { toolNamesFromState } from "./tool-surface-usage";

export { appendModelResponseMessages } from "./transcript-dedup";

export {
  appendSystemNote,
  isSystemNote,
  runUserNoteSchema,
  withUserNoteChange,
} from "./transcript-notes";

export { aggregateRunUsage } from "./usage-fold";

export { withStepLease, type StepLease } from "./executor";

export {
  shouldPublishToolStarted,
  toolArgsPreview,
  toolCardStarted,
  toolCardTerminal,
} from "./workflows/tool-card-events";

export { toolEventOutcome } from "./workflows/tool-event-outcome";

export { pendingToolCall, pendingToolCallSchema } from "./workflows/pending-tool-call";

export {
  CAPACITY_RETRY_DELAYS_MS,
  CAPACITY_RETRY_JITTER_MS,
  CHAT_TURN_CAP_LANDING_NOTE,
  chatTurnCap,
  chatTurnCapVerdict,
  openChatTurnRetries,
  resetChatTurnRetryBudgets,
  type ChatTurnRetries,
} from "./workflows/turn-budgets";

export {
  registerWorkflowReadinessCheck,
  type WorkflowReadinessVerdict,
} from "./workflows/readiness-port";

export {
  appendChildResultNotes,
  joinSpawnedChildren,
  type JoinSpawnedChildrenDeps,
} from "./sub-agent-join";

export { scheduleSubAgentJoinWakeJob } from "./sub-agent-join-wake-queue";

// Approval workers (ADR-0034). Their scheduling stays in `tool-runtime`.
export { approvalExpiryWorker } from "./approval-expiry-worker";

// The daily models.dev price sync (ADR-0016).
export { priceSyncWorker } from "./price-sync-worker";

// The one owner of a staged action's decision and expiry (ADR-0034).
export {
  stagedAction,
  type StagedActionDecision,
  type StagedActionRefusal,
  type StagedApproval,
} from "./staged-action";

export { approvalNotificationWorker } from "./approval-notification-worker";

export { listSpawnedChildRuns } from "./sub-agent-children";

export type { AgentDbExecutor } from "./registry";
