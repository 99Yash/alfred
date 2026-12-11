/**
 * Every tool call goes through `dispatchToolCall`: validate, check for repeats,
 * apply policy, then write an `action_stagings` row and execute or park.
 * `fast_path` tools execute inline with no row (ADR-0034, ADR-0069).
 */

import type { ApprovalCause } from "../../approval-rule";
import type {
  ApprovalReason,
  AskUserUnansweredReason,
  DirectRouteReason,
  HostReadRefusal,
  IntegrationAvailabilitySnapshot,
  IntegrationSlug,
  JsonValue,
  ToolName,
} from "@alfred/contracts";
import {
  APPROVAL_EXPIRY_MS,
  assertNever,
  hashToolInput,
  hashToolRequest,
  INTEGRATION_TOOLS,
  currentToolName,
  isMergedToolName,
  mergedToolCall,
  storedNameIsTool,
  toolNameOfStored,
  pathWords,
  toolActionWords,
  INTEGRATION_SLUGS,
  integrationFromToolName,
  inputMatchesWorkflowResourceScope,
  isIntegrationSlug,
  isTerminalStatus,
  getStringPath,
  jsonValueSchema,
  sanitizeErrorMessage,
  sanitizeToolResult,
  summarizeBody,
  toJsonValue,
  cancellationEnvelopeSchema,
  unknownEffectEnvelopeSchema,
  type CancellationEnvelope,
  type ToolUnavailabilityCode,
  type UnknownEffectEnvelope,
} from "@alfred/contracts";
import {
  recordDispatchRejection,
  startToolSpan,
  type DispatchRejectionInput,
  type DispatchRejectionOutcome,
  type RedactedToolInput,
  type ToolSpanCloser,
  type ToolSpanInput,
} from "@alfred/ai";
import {
  isInterruptedClaim,
  stagingMayHaveRun,
  stagingStore,
  type HostCallRecord,
  type InterruptedRestageResult,
  type PriorRejectionStatus,
  type StagingCommit,
  type StagingRow,
} from "./staging-store";
import { newHostCallLedger } from "./host-call-ledger";
import {
  HOST_READ_DELIVERY_MAX_BYTES,
  jsonBytes,
  scriptReadTooLarge,
} from "../../code-mode/result-budget";
import { STAGING_ARM, type GatedArmPolicy } from "./staging-arm";
import type {
  DeferredDispatch,
  RejectedToolResult,
  UnansweredQuestionsToolResult,
} from "../adapter";
import {
  callerLabel,
  questionToolInput,
  registerToolCallRoundAdapter,
  type DispatchStepLease,
  type ToolCallActor,
  type ToolCallDispatchArgs,
} from "@alfred/assistant/tool-runtime";
import {
  publicAppError,
  publicAppErrorFromStored,
  type AppErrorCode,
  type CredentialRepair,
} from "@alfred/contracts/app-errors";
import { logger, safeErrorDiagnostic } from "@alfred/logging";
import { mcpResultHasBinaryContent } from "../tools/mcp-binary-content";
import { enrichInvalidInputMessage } from "./invalid-input";
import { normalizeToolInputKeys } from "./normalize-keys";
import { emitReplicachePokes } from "@alfred/assistant/triggers";
import {
  resolveApprovalNotifyDelayMs,
  resolvePolicyDecision,
} from "@alfred/assistant/action-policies";
import { scheduleApprovalExpiryJob, scheduleApprovalNotificationJob } from "../../index";
import {
  countRunPassthroughCalls,
  PASSTHROUGH_PER_RUN_CEILING,
  passthroughBudgetExhausted,
  passthroughTruncationTelemetry,
} from "../tools/passthrough";
import { toolExecuteContext } from "../../context";
import { connectNudgesFromDispatch, executedResultOutcome } from "../result-routing";
import {
  approvalCauseFact,
  approvalCauseNow,
  approvalReasonOf,
  callRequiresApproval,
  forecastToolApproval,
} from "../../approval-rule";
import {
  decideReadRoute,
  readRouteReasonText,
  type ReadFacts,
  type ReadRoute,
} from "../../read-route";
import {
  getTool,
  NO_TOOL_EFFECTS,
  resolveToolAvailability,
  toolEffectsSchema,
  type BoundToolCall,
  type HostReadCall,
  type HostReadOutcome,
  type HostReadDispatcher,
  type HostReadRequest,
  type RegisteredTool,
  type ToolEffects,
  type ToolExecuteContext,
  type ToolExecution,
  type ToolInputBinding,
} from "../registry";
import { classifyToolFailure } from "../tool-failure";
import { readIntegrationAvailability } from "@alfred/assistant/connections";

type DispatchToolCallRoundAdapter = Parameters<typeof registerToolCallRoundAdapter>[0];

export type ToolCallDispatchResult = Awaited<ReturnType<DispatchToolCallRoundAdapter["dispatch"]>>;

type DispatchResult = ToolCallDispatchResult;

/** The boundary (`runDispatchStages`) attaches the cause. */
function deferred(): DeferredDispatch {
  return { kind: "deferred", approvalCause: null };
}

/**
 * A script read whose route is direct now, for a reason other than a card (ADR-0124 amendment
 * 2026-11-18). Only a `code_run_host` dispatch returns it, and `hostReadOutcome` turns it into a
 * refusal that names the route. A card keeps the `deferred` path.
 */
interface DirectRouteHostRead {
  kind: "direct_route";
  route: Extract<ReadRoute, { route: "direct" }>;
}

const UNKNOWN_TOOL_TRACE_NAME = "<unknown>";

const TOOLISH_NAME = /^[A-Za-z][A-Za-z0-9_.]*$/;

let dispatchRejectionRecorder: (args: DispatchRejectionInput) => void = recordDispatchRejection;

let toolSpanStarter: (args: ToolSpanInput) => ToolSpanCloser = startToolSpan;

let integrationAvailabilityReader: (userId: string) => Promise<IntegrationAvailabilitySnapshot> =
  readIntegrationAvailability;

type RejectionIssue = { code?: string; path?: readonly PropertyKey[] };

/**
 * PII-free fingerprint of a rejection. Adds sorted Zod `code@path` pairs, so
 * the same broken input repeated gives one countable signature.
 */
function rejectionSignature(
  toolName: string,
  outcome: DispatchRejectionOutcome,
  issues?: readonly RejectionIssue[],
  candidateToolName?: string,
): string {
  const base =
    candidateToolName === undefined
      ? `${toolName}:${outcome}`
      : `${toolName}:${candidateToolName}:${outcome}`;

  if (!issues || issues.length === 0) return base;

  const parts = issues
    .map((issue) => `${issue.code ?? "?"}@${(issue.path ?? []).map(pathPart).join(".")}`)
    .toSorted();

  return `${base}:${parts.join(",")}`;
}

function pathPart(part: PropertyKey): string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a `PropertyKey` is a string, number or symbol; the symbol arm has no text form.
  if (typeof part === "symbol") return "symbol";

  return String(part);
}

function safeUnknownToolCandidate(toolName: string): string | undefined {
  const trimmed = toolName.trim();

  if (trimmed.length === 0 || trimmed.length > 120 || !TOOLISH_NAME.test(trimmed)) return undefined;

  return summarizeBody(sanitizeErrorMessage(trimmed), 120);
}

function redactTraceInput(call: BoundToolCall): RedactedToolInput | undefined {
  try {
    return call.redactedInput();
  } catch (err) {
    logger.warn({ err }, "[dispatch] tool input redaction failed");

    return undefined;
  }
}

export function _setDispatchTraceSinksForTests(sinks: {
  rejectionRecorder?: (args: DispatchRejectionInput) => void;
  toolSpanStarter?: (args: ToolSpanInput) => ToolSpanCloser;
}): () => void {
  const previousRejectionRecorder = dispatchRejectionRecorder;
  const previousToolSpanStarter = toolSpanStarter;

  if (sinks.rejectionRecorder) dispatchRejectionRecorder = sinks.rejectionRecorder;

  if (sinks.toolSpanStarter) toolSpanStarter = sinks.toolSpanStarter;

  return () => {
    dispatchRejectionRecorder = previousRejectionRecorder;
    toolSpanStarter = previousToolSpanStarter;
  };
}

export function _setIntegrationAvailabilityReaderForTests(
  reader: (userId: string) => Promise<IntegrationAvailabilitySnapshot>,
): () => void {
  const previous = integrationAvailabilityReader;
  integrationAvailabilityReader = reader;

  return () => {
    integrationAvailabilityReader = previous;
  };
}

export function buildDispatchRejectionTraceInput(args: {
  dispatch: ToolCallDispatchArgs;
  outcome: DispatchRejectionOutcome;
  reason: string;
  issues?: readonly RejectionIssue[] | undefined;
  /** Safe grouping identity. Raw undeclared names must use `<unknown>`. */
  toolName?: string | undefined;
  /** Sanitized, bounded name the model asked for, for unknown tools. */
  candidateToolName?: string | undefined;
  /** The rejected call's redacted input. An unparsed input has none. */
  input?: RedactedToolInput | undefined;
  startedAt?: Date;
}): DispatchRejectionInput {
  const toolName = args.toolName ?? args.dispatch.toolName;

  return {
    runId: args.dispatch.runId,
    toolName,
    candidateToolName: args.candidateToolName,
    toolCallId: args.dispatch.toolCallId,
    userId: args.dispatch.userId,
    caller: callerLabel(args.dispatch.caller),
    stepId: args.dispatch.stepId,
    outcome: args.outcome,
    reason: args.reason,
    signature: rejectionSignature(toolName, args.outcome, args.issues, args.candidateToolName),
    detail: args.issues,
    input: args.input,
    startedAt: args.startedAt ?? new Date(),
  };
}

/** Trace a call that stopped before execute. Never throws: the recorder swallows errors. */
function recordRejection(args: {
  dispatch: ToolCallDispatchArgs;
  outcome: DispatchRejectionOutcome;
  reason: string;
  issues?: readonly RejectionIssue[] | undefined;
  toolName?: string | undefined;
  candidateToolName?: string | undefined;
  input?: RedactedToolInput | undefined;
}): void {
  dispatchRejectionRecorder(buildDispatchRejectionTraceInput(args));
}

/**
 * Turn a {@link ToolUnavailabilityCode} into a dispatch result.
 * `feature_disabled` stays hidden: the user turned the ADR-0074 tier off, so the
 * model must not mention it. Other codes are obstacles the model should explain.
 */
function unavailableToolResult(args: {
  toolName: ToolName;
  integration: IntegrationSlug;
  code: ToolUnavailabilityCode;
  reason: string;
  repair: CredentialRepair | undefined;
}): DispatchResult {
  if (args.code === "feature_disabled") {
    return {
      kind: "feature_disabled",
      result: {
        status: "feature_disabled",
        toolName: args.toolName,
        integration: args.integration,
        message: args.reason,
      },
    };
  }

  return {
    kind: "not_allowed",
    result: {
      status: "not_allowed",
      toolName: args.toolName,
      integration: args.integration,
      message: args.reason,
    },
    // Only the availability floor sets this. Policy refusals must not cause a connect nudge.
    unavailability: args.code,
    ...(args.repair ? { repair: args.repair } : {}),
  };
}

/**
 * A stage either settles the call with a result or continues with the next state. A stage
 * defers only when `deferIfGated` is set.
 */
type DispatchStageOutcome<Next> =
  | DispatchResult
  | DeferredDispatch
  | DirectRouteHostRead
  | { readonly continueWith: Next };

type DispatchStage<In, Next> = (input: In) => Promise<DispatchStageOutcome<Next>>;

function continueWith<Next>(next: Next) {
  return { continueWith: next };
}

function isContinue<Next>(
  outcome: DispatchStageOutcome<Next>,
): outcome is { readonly continueWith: Next } {
  return "continueWith" in outcome;
}

interface ResolvedDispatch {
  args: ToolCallDispatchArgs;
  toolName: ToolName;
  tool: RegisteredTool;
  integration: IntegrationSlug;
  workflowCapabilities: NonNullable<ToolCallDispatchArgs["requiredCapabilities"]>;
  /** Return `deferred` instead of a write that would stage a card. Only the round sets it. */
  deferIfGated: boolean;
  /**
   * The reason of the card of this call, from the stage that read or wrote its row. The boundary
   * (`runDispatchStages`) attaches it to the result (ADR-0130 amendment (c)).
   */
  approval: ApprovalNote;
  /**
   * `args.input` is the saved input of an approved staging row, not the caller's input. Its
   * server fields are already bound, so `bindServerFields` does not run again.
   */
  savedInput?: true;
}

interface ValidatedDispatch extends ResolvedDispatch {
  call: BoundToolCall;
  ctx: ToolExecuteContext;
  arm: GatedArmPolicy;
}

interface SuppressedDispatch extends ValidatedDispatch {
  proposedInputHash: string;
  requestHash: string;
}

/**
 * Resolve the tool, recover saved staging, validate, suppress repeats, then stage or execute.
 * Approval resume uses this same entry point.
 */
export async function dispatchToolCall(args: ToolCallDispatchArgs): Promise<DispatchResult> {
  const result = await runDispatchStages(args, false);

  // Only `deferIfGated` defers, and this entry point never sets it.
  if (result.kind === "deferred") {
    throw new Error(`[dispatch] ${args.toolName} deferred without deferIfGated`);
  }

  return refuseHostRouteOutsideScript(result, args);
}

/** Only a script's nested dispatch runs as `code_run_host`, and it does not use these entry points. */
function refuseHostRouteOutsideScript<Result extends { kind: string }>(
  result: Result | DirectRouteHostRead,
  args: ToolCallDispatchArgs,
): Result {
  if (isDirectRouteHostRead(result)) {
    throw new Error(`[dispatch] ${args.toolName} returned a host route outside a script`);
  }

  return result;
}

function isDirectRouteHostRead(result: { kind: string }): result is DirectRouteHostRead {
  return result.kind === "direct_route";
}

/**
 * The round's parallel entry point under chat full autonomy. It runs the call as
 * `dispatchToolCall` does, but returns `deferred` before any write if the live gate would stage
 * a card. A switch to Review mid-round then cannot stage two cards beside each other.
 */
async function dispatchToolCallUnlessGated(
  args: ToolCallDispatchArgs,
): Promise<DispatchResult | DeferredDispatch> {
  return refuseHostRouteOutsideScript(await runDispatchStages(args, true), args);
}

/** The reason of the card of one call. A stage sets it when it reads or writes the call's row. */
interface ApprovalNote {
  reason: ApprovalReason | null;
}

/**
 * The one result boundary of dispatch (ADR-0130 amendment (c)). The stages note the reason of the
 * card from the row. Here the result of a card gets the reason and the settings that remove such
 * a card under current policy. No stage attaches the cause by hand.
 */
async function runDispatchStages(
  args: ToolCallDispatchArgs,
  deferIfGated: boolean,
): Promise<DispatchResult | DeferredDispatch | DirectRouteHostRead> {
  const approval: ApprovalNote = { reason: null };
  const result = await runStages(args, deferIfGated, approval);

  if (
    result.kind !== "executed" &&
    result.kind !== "failed" &&
    result.kind !== "rejected" &&
    result.kind !== "deferred"
  ) {
    return result;
  }

  const cause = await approvalCauseNow(
    args.userId,
    approval.reason,
    args.approvalThreadId !== undefined,
  );

  return cause === null ? result : { ...result, approvalCause: cause };
}

/**
 * A call of a merged tool becomes a call of its path, with its input mapped (run-surface.md
 * decision 26). A checkpoint that a server from before the merge saved can hold such a call. A
 * staging row that it wrote keeps the old name and the old input: {@link storedNameIsTool} accepts
 * the name, and {@link bindSavedInput} maps the input before a bind.
 */
function withMergedCall(args: ToolCallDispatchArgs): ToolCallDispatchArgs {
  if (!isMergedToolName(args.toolName)) return args;
  const mapped = mergedToolCall(args.toolName, args.input);

  return { ...args, toolName: mapped.toolName, input: mapped.input };
}

/** A saved input of a staging row, mapped for its current tool, and its bind. */
interface SavedInputBinding {
  input: unknown;
  binding: ToolInputBinding;
}

/**
 * Binds a saved input of a staging row. A row that a server from before the merge wrote holds the
 * old name and the old input, so the input maps with `mergedToolCall` before the bind (decision
 * 26). An input that a restage already mapped does not parse as the old input, so it stays as it
 * is.
 */
function bindSavedInput(row: StagingRow, tool: RegisteredTool, saved: unknown): SavedInputBinding {
  const input = isMergedToolName(row.toolName) ? mergedToolCall(row.toolName, saved).input : saved;

  return { input, binding: tool.bind(input) };
}

async function runStages(
  args: ToolCallDispatchArgs,
  deferIfGated: boolean,
  approval: ApprovalNote,
): Promise<DispatchResult | DeferredDispatch | DirectRouteHostRead> {
  const registry = await resolveRegistryStage(withMergedCall(args));

  if (!isContinue(registry)) return registry;

  // A saved claim must become a card even when a deploy changed the input schema.
  const resumed = await resumeSavedStagingStage({
    ...registry.continueWith,
    deferIfGated,
    approval,
  });

  if (!isContinue(resumed)) return resumed;

  const validated = await validateInputStage(resumed.continueWith);

  if (!isContinue(validated)) return validated;

  const suppressed = await suppressRepeatedStage(validated.continueWith);

  if (!isContinue(suppressed)) return suppressed;

  const terminal = await stageOrResumeStage(suppressed.continueWith);

  // Always settles: `continueWith` is `never` here.
  if (!isContinue(terminal)) return terminal;

  return terminal.continueWith;
}

/** Stage 1: find the tool, then check the workflow envelope, availability, and the active surface. */
const resolveRegistryStage: DispatchStage<
  ToolCallDispatchArgs,
  Omit<ResolvedDispatch, "deferIfGated" | "approval">
> = async (args) => {
  // A checkpoint saves a path for an old name (`pendingToolCall`), and a card that waits holds a
  // path (migration 0194). The map stays for a name from a row that the column types as history:
  // a server from before this release can still have saved the model's old name in a checkpoint
  // (run-surface.md decision 16).
  const declaredName = currentToolName(args.toolName);

  if (declaredName === null) {
    const message = undeclaredToolMessage(args.toolName, args.allowedIntegrations);
    recordRejection({
      dispatch: args,
      toolName: UNKNOWN_TOOL_TRACE_NAME,
      candidateToolName: safeUnknownToolCandidate(args.toolName),
      outcome: "unknown_tool",
      reason: "Tool is not declared",
    });

    return {
      kind: "unknown_tool",
      result: {
        status: "unknown_tool",
        toolName: args.toolName,
        message,
      },
    };
  }

  const toolName = declaredName;
  const tool = getTool(toolName);

  if (!tool) {
    const message = `Tool '${toolName}' is not registered`;
    recordRejection({ dispatch: args, outcome: "unknown_tool", reason: message, toolName });

    return {
      kind: "unknown_tool",
      result: {
        status: "unknown_tool",
        toolName,
        message,
      },
    };
  }

  const integration = integrationFromToolName(toolName);

  if (args.allowedTools && !args.allowedTools.includes(toolName)) {
    const message = `Tool '${toolName}' is outside this workflow revision's approved capability envelope.`;
    recordRejection({ dispatch: args, outcome: "not_allowed", reason: message, toolName });

    return {
      kind: "not_allowed",
      result: { status: "capability_mismatch", toolName, integration, message },
    };
  }

  const workflowCapabilities = args.allowedTools
    ? (args.requiredCapabilities?.filter((capability) => capability.tool === toolName) ?? [])
    : [];

  if (args.allowedTools && workflowCapabilities.length !== 1) {
    const message = `Tool '${toolName}' does not have one exact approved capability binding.`;
    recordRejection({ dispatch: args, outcome: "not_allowed", reason: message, toolName });

    return {
      kind: "not_allowed",
      result: { status: "capability_mismatch", toolName, integration, message },
    };
  }

  // Always re-check: the surface was built at turn start, and a grant, cap, or
  // kill switch can change since then. Cheap: the snapshot read is lazy and
  // memoized per user for a few seconds.
  const availability = await resolveToolAvailability({
    tool,
    allowed: new Set(args.allowedIntegrations ?? []),
    context: args.runContext,
    loadSnapshot: () => integrationAvailabilityReader(args.userId),
    accountRef: workflowCapabilities[0]?.accountRef,
  });

  if (!availability.available) {
    recordRejection({
      dispatch: args,
      outcome: availability.code === "feature_disabled" ? "feature_disabled" : "not_allowed",
      reason: availability.reason,
      toolName,
    });

    return unavailableToolResult({
      toolName,
      integration,
      code: availability.code,
      reason: availability.reason,
      repair: availability.repair,
    });
  }

  if (!args.activeTools.includes(toolName)) {
    const message =
      `Tool '${toolName}' was inactive. Its exact schema will be available on the next turn; ` +
      "issue a fresh call using that schema.";

    recordRejection({ dispatch: args, outcome: "inactive_tool", reason: message, toolName });

    return {
      kind: "inactive_tool",
      result: {
        status: "inactive_tool",
        toolName,
        message,
        recovery: { kind: "activate_and_reissue", toolName },
      },
    };
  }

  return continueWith({ args, toolName, tool, integration, workflowCapabilities });
};

/** Recover saved claims and decisions before a deploy's new schema can reject the old call. */
const resumeSavedStagingStage: DispatchStage<ResolvedDispatch, ResolvedDispatch> = async (
  resolved,
) => {
  const { args, tool, toolName } = resolved;
  const arm = STAGING_ARM[tool.staging];

  if (arm === null) return continueWith(resolved);

  let row = await stagingStore().readStaging({ runId: args.runId, toolCallId: args.toolCallId });

  if (row === null) return continueWith(resolved);

  if (!storedNameIsTool(row.toolName, toolName)) {
    throw new Error(
      `[dispatch] toolName mismatch on re-dispatch (run=${args.runId}, toolCallId=${args.toolCallId})`,
    );
  }

  // A script read's id comes from its request, so a saved row must hold the same input. The
  // check makes a mismatch loud: the saved result of one read must never answer another. It
  // binds the input the way `validateInputStage` did when the row was written. A merged read gets a
  // new hash, so its id finds no row from before the merge (decision 26).
  if (args.runContext.readPath === "code_run_host") {
    const binding = tool.bind(normalizeToolInputKeys(args.input, tool.modelInputSchema).input);

    if (!binding.success || hashToolInput(toolName, binding.call.input) !== row.proposedInputHash) {
      throw new Error(
        `[dispatch] input mismatch on a script read re-dispatch (run=${args.runId}, toolCallId=${args.toolCallId})`,
      );
    }
  }

  const fence = await stagingStore().readCancellationFence(args.runId);

  if (fence.generation > args.fence.generation) {
    return {
      kind: "fenced",
      stagingId: null,
      result: synthesizeCancelledByFence(stagingMayHaveRun(row)),
    };
  }

  const unavailableRun = await refuseUnavailableRun(resolved, args.input);

  if (unavailableRun) return unavailableRun;

  if (isInterruptedClaim(row)) {
    // A restage can write a card, so the serial lane owns it. No setting removes that card.
    if (resolved.deferIfGated) return deferred();

    // The claim itself proves that a write may have started, even if replay classification changed.
    const restage = await restageInterruptedCall(row, resolved);

    switch (restage.kind) {
      case "restaged":
        return waitForStagingApproval(restage.row, args, arm, true);
      case "moved":
        row = restage.row;
        break;
      case "fenced":
        return closeFencedRow(row, dispatchContext(resolved));
      // Do not write the row. A run that ended without a cancel must not label the call cancelled.
      case "lease_lost":
      case "run_ended":
        throw new Error(
          `[dispatch] ${toolName} not restaged: ${restage.kind} (run=${args.runId}, staging=${row.id}, attempt=${args.attempt})`,
        );
      default:
        return assertNever(restage, "interrupted restage result");
    }
  }

  resolved.approval.reason = row.approvalReason;

  switch (row.status) {
    case "pending":
      if (row.requiresApproval) {
        return resolved.deferIfGated ? deferred() : waitForStagingApproval(row, args, arm, false);
      }

      return continueWith(resolved);
    case "approved": {
      const { input: savedInput, binding } = bindSavedInput(
        row,
        tool,
        row.decidedInput ?? row.proposedInput,
      );

      if (!binding.success) {
        return failApprovedInput(row, resolved, binding.error.issues);
      }

      return continueWith({
        ...resolved,
        // The question tool keeps the model's input; every other tool runs the saved one.
        ...(tool.staging === "question" ? {} : { savedInput: true as const }),
        args: {
          ...args,
          // The question's model input excludes answers; its approved row supplies them later.
          input: tool.staging === "question" ? args.input : savedInput,
        },
      });
    }

    case "rejected":
    case "expired":
    case "executed":
    case "failed":
      return replaySettledStaging(row, resolved);
    default:
      return assertNever(row.status, "saved staging status");
  }
};

/** Bind provider clients lazily for this dispatch identity. */
function dispatchContext(resolved: ResolvedDispatch): ToolExecuteContext {
  const { args, workflowCapabilities } = resolved;

  return toolExecuteContext({
    runId: args.runId,
    scratchpadRunId: args.scratchpadRunId ?? args.runId,
    stepId: args.stepId,
    toolCallId: args.toolCallId,
    userId: args.userId,
    timezone: args.timezone,
    caller: args.caller,
    runContext: args.runContext,
    activeTools: args.activeTools,
    chat: args.chat,
    approvalThreadId: args.approvalThreadId,
    modelId: args.modelId,
    allowedIntegrations: args.allowedIntegrations,
    accountRef: workflowCapabilities[0]?.accountRef,
    hostRead: hostReadDispatcher(args),
    hostCalls: newHostCallLedger(),
  });
}

/**
 * The record of a `system.code_run` call's host reads, frozen now, for the staged commit. Absent
 * for a call that made no host read.
 */
function hostCallRecord(ctx: ToolExecuteContext): HostCallRecord | undefined {
  const entries = ctx.hostCalls?.freeze() ?? [];

  return entries.length > 0 ? { userId: ctx.userId, runId: ctx.runId, entries } : undefined;
}

/**
 * The host reads of one `system.code_run` call. Each nested call's id names its exact request:
 * `<toolCallId>#<tool and input hash>.<occurrence>`. `run`'s request order is not stable on a
 * restart, because fresh discovery or another completion order of parallel reads can give one
 * position to a different read. With this id, a restart replays the saved result of the same
 * read only. The occurrence counts equal requests, so a repeat of one read gets its own row.
 */
function hostReadDispatcher(parent: ToolCallDispatchArgs): HostReadDispatcher {
  const occurrences = new Map<string, number>();

  return (request) => {
    const key = hashToolInput(request.toolName, request.input).replace(/^fnv1a64:/, "");
    const occurrence = (occurrences.get(key) ?? 0) + 1;

    occurrences.set(key, occurrence);

    return dispatchHostRead(parent, request, `${parent.toolCallId}#${key}.${occurrence}`);
  };
}

/**
 * `mcp.call` is also the MCP write path, so it is not a `codeModeRead` tool. `mcp.read` checks
 * the descriptor's `readOnlyHint` first, and a write keeps the `high` floor, which the gate refuses.
 */
const MCP_CALL_TOOL = "mcp.call" satisfies ToolName;

/**
 * ADR-0124: one read of a `system.code_run` script, as a nested dispatch of the parent call. The
 * nested call keeps every gate, its own staging row, and its own span. It runs in the
 * `deferIfGated` mode, so a call that needs a card writes nothing and comes back as
 * `needs_approval`. It keeps the parent's thread, so chat full autonomy waives the card here the
 * same as for a direct call (owner, 2026-11-17). `deferIfGated` returns before any card.
 */
async function dispatchHostRead(
  parent: ToolCallDispatchArgs,
  request: HostReadRequest,
  toolCallId: string,
): Promise<HostReadOutcome> {
  const tool = getTool(request.toolName);

  const call: HostReadCall = {
    callId: toolCallId,
    toolName: request.toolName,
    input: hostReadInput(tool, request.input),
    stagingId: null,
  };

  if (!tool || !(tool.codeModeRead || request.toolName === MCP_CALL_TOOL)) {
    return {
      kind: "refused",
      refusal: "not_a_read",
      message: `'${request.toolName}' is not a read that a script can run.`,
      call,
    };
  }

  const result = await runDispatchStages(
    {
      ...parent,
      ...hostReadActor(parent),
      toolCallId,
      toolName: request.toolName,
      input: request.input,
      // The script's host functions are its surface, so the read is active inside it.
      activeTools: [...parent.activeTools, request.toolName],
    },
    true,
  );

  return hostReadOutcome(result, request, {
    ...call,
    stagingId: "stagingId" in result ? result.stagingId : null,
  });
}

/**
 * The input of a host read for the evidence record: parsed, with the tool's secret redaction.
 * Null when it does not parse, so a value that may hold a secret is not kept.
 */
function hostReadInput(tool: RegisteredTool | undefined, input: unknown): JsonValue | null {
  if (!tool) return null;

  const redacted = storedTraceInput(
    tool,
    normalizeToolInputKeys(input, tool.modelInputSchema).input,
  );

  return jsonValueSchema.safeParse(redacted).data ?? null;
}

/**
 * The parent's actor, with the `code_run_host` read path. In a `code_run` run the gate refuses a
 * direct read; this context lets the script's read through the same gate (ADR-0124).
 */
function hostReadActor(parent: ToolCallActor): ToolCallActor {
  // The two arms are the same. Each arm narrows the union, so the spread keeps its `caller` pair.
  return parent.caller === "boss"
    ? { caller: parent.caller, runContext: { ...parent.runContext, readPath: "code_run_host" } }
    : { caller: parent.caller, runContext: { ...parent.runContext, readPath: "code_run_host" } };
}

/** The catalog code of a floor refusal for a connection. Other refusals keep their own kind. */
function catalogCodeOfUnavailability(code: ToolUnavailabilityCode): AppErrorCode | undefined {
  switch (code) {
    case "not_connected":
      return "connection_required";
    case "needs_reauth":
      return "reauth_required";
    case "missing_scope":
      return "scope_required";
    case "feature_disabled":
    case "not_allowed":
    case "requires_thread":
    case "wrong_caller":
      return undefined;
    default:
      return assertNever(code, "tool unavailability code");
  }
}

function hostReadOutcome(
  result: DispatchResult | DeferredDispatch | DirectRouteHostRead,
  request: HostReadRequest,
  call: HostReadCall,
): HostReadOutcome {
  switch (result.kind) {
    case "executed": {
      const value = toJsonValue(result.toolResult);

      // The output was declared structured, so a binary block is a named failure, not a value.
      // No hint to call it directly: its declaration still routes a direct call to the script.
      if (request.toolName === MCP_CALL_TOOL && mcpResultHasBinaryContent(value)) {
        return {
          kind: "refused",
          refusal: "binary_output",
          message:
            "This read returned binary content (an image, audio, or file bytes), and this chat " +
            "cannot read binary content. Tell the user that the item is binary, or read a text " +
            "form of it with another tool.",
          call,
        };
      }

      return {
        kind: "executed",
        value,
        bytes: jsonBytes(value),
        call,
        evidence: result.effects.evidence,
      };
    }

    case "direct_route":
      return {
        kind: "refused",
        refusal: hostRefusalOf(result.route.reason),
        message: `${request.toolName} runs as a direct call now, not in a script. ${readRouteReasonText(result.route)} ${directCallHint(request.toolName)}`,
        call,
      };
    case "deferred":
      return {
        kind: "refused",
        refusal: "needs_approval",
        message:
          "This read waits for the user's approval, and a script cannot show the approval card. " +
          `Call ${request.toolName} as a direct tool call with the same input: the user sees ` +
          `the card there.${approvalCauseSuffix(result.approvalCause)}`,
        call,
        ...(result.approvalCause === null ? {} : { approvalCause: result.approvalCause }),
      };
    // The catalog code and the repairs go to the guest and the ledger, so a script that catches
    // the failure does not hide the offer (ADR-0138 amendment 2026-12-07, decision 2). The offers
    // come from the one rule that a direct call uses (`connectNudgesFromDispatch`).
    case "failed":
      return {
        kind: "refused",
        refusal: failedHostRefusalOf(result.error.code),
        message: result.error.message,
        call,
        code: result.error.code,
        connectNudges: connectNudgesFromDispatch(result),
      };
    // A replayed rejection keeps the reason of its card, so the `code_run` result names it.
    case "rejected":
      return {
        kind: "refused",
        refusal: "rejected",
        message: result.result.reason,
        call,
        ...(result.approvalCause ? { approvalCause: result.approvalCause } : {}),
      };
    // A floor refusal for a connection gives the script the code that a direct failure gives.
    case "not_allowed": {
      // The floor reads a Google row that lacks a scope as `needs_reauth`; its repair says scopes.
      const code =
        result.unavailability === undefined
          ? undefined
          : result.repair?.need.kind === "scopes"
            ? "scope_required"
            : catalogCodeOfUnavailability(result.unavailability);

      return {
        kind: "refused",
        refusal: result.kind,
        message: result.result.message,
        call,
        ...(code ? { code } : {}),
        connectNudges: connectNudgesFromDispatch(result),
      };
    }

    // One rule for each kind (`connectNudgesFromDispatch`), for a direct call and a script read.
    case "blocked":
    case "fenced":
    case "invalid_input":
    case "unknown_tool":
    case "feature_disabled":
      return {
        kind: "refused",
        refusal: result.kind,
        message: result.result.message,
        call,
        connectNudges: connectNudgesFromDispatch(result),
      };
    // The read is in `activeTools`, so this is a dispatch fault, not a model fault.
    case "inactive_tool":
      return { kind: "refused", refusal: "not_allowed", message: result.result.message, call };
    // `deferIfGated` returns before a card, and no read asks.
    case "staged":
    case "unanswered":
      throw new Error(`[dispatch] a host read returned '${result.kind}'`);
    default:
      return assertNever(result, "host read dispatch result");
  }
}

/**
 * The guest gets only a message and a code from a refused read, so the cause goes in the message
 * as JSON facts, the same shape as a direct call's `approvalCause` (ADR-0130 decision 4).
 */
function approvalCauseSuffix(cause: ApprovalCause | null): string {
  if (cause === null) return "";

  return ` approvalCause: ${JSON.stringify(approvalCauseFact(cause))}`;
}

/** The refusal code of a host read whose dispatch failed with a named failure. */
function failedHostRefusalOf(code: AppErrorCode): HostReadRefusal {
  if (code === "mcp_read_route_changed") return "route_changed";

  if (code === "script_read_output_too_large") return "output_too_large";

  return "failed";
}

/** The refusal code of a host read that runs direct now. A card keeps `needs_approval`. */
function hostRefusalOf(reason: DirectRouteReason): HostReadRefusal {
  switch (reason) {
    case "not_a_confirmed_read":
      return "not_a_read";
    case "binary_output":
      return "binary_output";
    case "undeclared_output":
      return "undeclared_output";
    case "needs_approval":
      return "needs_approval";
    default:
      return assertNever(reason, "direct read route reason");
  }
}

function directCallHint(toolName: ToolName): string {
  return toolName === MCP_CALL_TOOL
    ? "Call it through mcp.call with the same ref and arguments."
    : `Call ${toolName} as a direct tool call with the same input.`;
}

/**
 * Bind the fields that only the server writes (ADR-0088 amendment 2026-11-18), before every
 * decision. A saved staging input already holds them: its approval binds to them, so a resume
 * keeps them and never binds again.
 */
async function bindServerFields(
  resolved: ResolvedDispatch,
  call: BoundToolCall,
  ctx: ToolExecuteContext,
): Promise<BoundToolCall> {
  if (call.bindServerFields === null || resolved.savedInput === true) return call;

  const bound = await call.bindServerFields(ctx);

  // The tool built the value from its own parsed input, so a parse failure is a wiring bug.
  if (!bound.success) {
    throw new Error(`[dispatch] ${resolved.toolName} bound server fields that do not parse`);
  }

  return bound.call;
}

/** Stage 2: validate input, then run `join` and `fast_path` tools inline. */
const validateInputStage: DispatchStage<ResolvedDispatch, ValidatedDispatch> = async (resolved) => {
  const { args, toolName, tool, integration, workflowCapabilities } = resolved;
  // Fix key casing (`max_results` -> `maxResults`). Use the model-facing schema:
  // the runtime one for `alfred.run.ask` also has the user's `answers` (ADR-0099).
  const normalized = normalizeToolInputKeys(args.input, tool.modelInputSchema);

  if (normalized.renamed.length > 0) {
    // Shows how often this repair fires, and on which keys.
    logger.debug(
      { event: "tool_input_keys_normalized", toolName, renamed: normalized.renamed },
      "Normalized tool-input param keys before validation",
    );
  }

  const binding = tool.bind(normalized.input);

  if (!binding.success) {
    // List model-facing params only, so the model is not invited to send a runtime-only field.
    const message = enrichInvalidInputMessage(
      binding.error.message,
      tool.modelInputSchema,
      binding.error.issues,
    );

    recordRejection({
      dispatch: args,
      outcome: "invalid_input",
      reason: message,
      issues: binding.error.issues,
      toolName,
    });

    return {
      kind: "invalid_input",
      result: {
        status: "invalid_input",
        toolName,
        message,
        issues: binding.error.issues,
      },
    };
  }

  const ctx = dispatchContext(resolved);
  const call = await bindServerFields(resolved, binding.call, ctx);
  const input = call.input;
  const approvedResourceScope = workflowCapabilities[0]?.resourceScope;

  if (approvedResourceScope && !inputMatchesWorkflowResourceScope(input, approvedResourceScope)) {
    const message = `Tool '${toolName}' input is outside this workflow revision's approved resource boundary.`;
    recordRejection({ dispatch: args, outcome: "not_allowed", reason: message, toolName });

    return {
      kind: "not_allowed",
      result: { status: "capability_mismatch", toolName, integration, message },
    };
  }

  // A refusal that depends on the caller, which the schema cannot express. Its owner decides it.
  const refusal = call.refusal(ctx);

  if (refusal !== null) {
    recordRejection({
      dispatch: args,
      outcome: "invalid_input",
      reason: refusal,
      toolName,
      input: redactTraceInput(call),
    });

    return {
      kind: "invalid_input",
      result: {
        status: "invalid_input",
        toolName,
        message: refusal,
      },
    };
  }

  // `fast_path` skips only the approval gate; the checks above still ran.
  switch (tool.staging) {
    case "fast_path":
      return executeFastPath(call, ctx);
    case "question": {
      // ADR-0099: only the user fills `answers`. A fresh call with answers is the
      // model answering itself. Backstop: the model schema has no `answers` key.
      const question = questionToolInput.parse(input);

      if (question.answers !== undefined) {
        const message =
          `Tool '${toolName}' input must not include 'answers'. The user fills the answers on ` +
          "the question card; send only 'context' and 'questions'.";

        recordRejection({
          dispatch: args,
          outcome: "invalid_input",
          reason: message,
          toolName,
          input: redactTraceInput(call),
        });

        return {
          kind: "invalid_input",
          result: { status: "invalid_input", toolName, message },
        };
      }

      break;
    }

    case "staged":
    case "confirm":
      break;
    default:
      return assertNever(tool.staging, "tool staging mode");
  }

  // Only `staged`, `confirm`, and `question` reach here, so the arm is non-null.
  const arm: GatedArmPolicy = STAGING_ARM[tool.staging];

  return continueWith({ ...resolved, call, ctx, arm });
};

/**
 * Stage 3: refuse before any write if the run was cancelled, an identical effect
 * is still `unknown`, or the user already settled this exact proposal.
 */
const suppressRepeatedStage: DispatchStage<ValidatedDispatch, SuppressedDispatch> = async (
  validated,
) => {
  const { args, toolName, arm, call, ctx } = validated;
  const input = call.input;

  const proposedInputHash = hashToolInput(toolName, input);

  // `cancelRunInTx` bumps the generation, so a newer one means the run was
  // cancelled mid-step. `executeAndCommit` reads it again before execute,
  // because the awaits below reopen the window.
  const fence = await stagingStore().readCancellationFence(args.runId);

  if (fence.generation > args.fence.generation) {
    return {
      kind: "fenced",
      stagingId: null,
      result: synthesizeCancelledByFence(false),
    };
  }

  // Includes the target account, so the same args on another account are a different effect.
  const requestHash = hashToolRequest(toolName, input, ctx.accountRef);

  // An identical effect still `unknown` may have been delivered, so a repeat risks a duplicate.
  const unresolvedBarrier = await stagingStore().findUnresolvedUnknown({
    userId: args.userId,
    requestHash,
  });

  if (unresolvedBarrier) {
    return {
      kind: "blocked",
      stagingId: null,
      result: synthesizeBlockedByUnknownEffect(),
    };
  }

  // The user already answered this exact proposal in this run (ADR-0034 scopes
  // the index per run). Replay the answer without a new row or notification.
  const priorReject = await stagingStore().findPriorRejection({
    runId: args.runId,
    toolName,
    proposedInputHash,
    input: jsonValueSchema.parse(input),
    statuses: arm.priorRejectionStatuses,
  });

  if (priorReject) {
    // A replay under a new call ID still names the setting (ADR-0130 amendment (c)).
    validated.approval.reason = priorReject.approvalReason;

    return settleWithoutExecution(arm, {
      dispatch: args,
      traceInput: redactTraceInput(call),
      toolName,
      stagingId: null,
      input,
      status: priorReject.status === "expired" ? "expired" : "rejected",
      reason: priorReject.reason,
      mayHaveRun: priorReject.mayHaveRun === true,
    });
  }

  return continueWith({ ...validated, proposedInputHash, requestHash });
};

/**
 * The chat thread's full-autonomy flag (ADR-0069 amendment). Read live, not from a run snapshot,
 * so a switch mid-turn applies to the next call. No thread means a background run: `false`.
 */
async function readFullAutonomy(
  run: Pick<ToolCallDispatchArgs, "userId" | "approvalThreadId">,
): Promise<boolean> {
  if (run.approvalThreadId === undefined) return false;

  return stagingStore().readThreadFullAutonomy({
    userId: run.userId,
    threadId: run.approvalThreadId,
  });
}

/**
 * When a new approval card notifies the user, and when it expires. The `staging-expire` worker
 * auto-rejects at `expiresAt`, so an approval cannot park a run forever. Both times use one clock
 * reading. A first card and a restaged card both get their times here.
 */
async function approvalDeadlines(
  userId: string,
): Promise<{ notifyAfterAt: Date; expiresAt: Date }> {
  const notifyDelayMs = await resolveApprovalNotifyDelayMs(userId);
  const now = Date.now();

  return {
    notifyAfterAt: new Date(now + notifyDelayMs),
    expiresAt: new Date(now + APPROVAL_EXPIRY_MS),
  };
}

/** The lease that a claim and a restage fence on. The dispatch args are its only source. */
function stepLease(args: ToolCallDispatchArgs): DispatchStepLease {
  return { runId: args.runId, attempt: args.attempt, fence: args.fence };
}

/** The staging write autocommits, so a run that has ended cannot gain a new card. */
async function refuseUnavailableRun(
  resolved: ResolvedDispatch,
  input: unknown,
): Promise<DispatchResult | null> {
  const runStatus = await stagingStore().readRunStatus(resolved.args.runId);

  if (runStatus !== null && !isTerminalStatus(runStatus)) return null;

  return {
    kind: "rejected",
    stagingId: null,
    result: synthesizeRejection({
      toolName: resolved.toolName,
      proposedInput: input,
      reason: runStatus === null ? "run is unavailable" : `run is already ${runStatus}`,
    }),
  };
}

/**
 * ADR-0124 decision 1 and its amendment of 2026-11-18: dispatch decides the route of each call
 * again with `decideReadRoute`, from the call's read facts and its live `requiresApproval`.
 * Discovery only quoted the route (`route-quote.ts`), and a policy can change between the two.
 *
 * - A direct call in a `code_run` run whose route is the script is refused. Only a fresh
 *   proposal: a replay or a resume has a row, and its call already passed. The result marks the
 *   call a verified read, so the finalize guard does not count it as a failed write.
 * - A script read whose route is direct for a reason other than a card returns the route, so the
 *   script gets a refusal that names it. A card keeps the `deferred` path of the caller.
 */
async function refuseMisroutedRead(
  suppressed: SuppressedDispatch,
  requiresApproval: boolean,
  readFacts: () => Promise<ReadFacts>,
): Promise<DispatchResult | DirectRouteHostRead | null> {
  const { args, toolName, call } = suppressed;
  const { readPath } = args.runContext;

  if (readPath === "code_run_host") {
    const route = decideReadRoute(await readFacts(), requiresApproval);

    if (route.route === "script" || route.reason === "needs_approval") return null;

    return { kind: "direct_route", route };
  }

  // A call that waits for a card is direct whatever its facts say.
  if (readPath !== "code_run" || requiresApproval) return null;

  const route = decideReadRoute(await readFacts(), requiresApproval);

  if (route.route !== "script") return null;

  if (await stagingStore().readStaging({ runId: args.runId, toolCallId: args.toolCallId })) {
    return null;
  }

  const howToCall =
    toolName === MCP_CALL_TOOL
      ? "mcp.read(ref, args) with this ref"
      : `${toolName}(input) with the same input`;

  const message =
    `In this chat this call runs only inside system.code_run now. ${readRouteReasonText(route)} ` +
    `Call ${howToCall} in a script.`;

  recordRejection({
    dispatch: args,
    outcome: "invalid_input",
    reason: message,
    toolName,
    input: redactTraceInput(call),
  });

  return {
    kind: "invalid_input",
    verifiedRead: true,
    result: { status: "invalid_input", toolName, message },
  };
}

/**
 * Stage 4: upsert the staging row, then act on its status. Pending parks or
 * executes, approved executes the decided input, and settled rows replay.
 */
const stageOrResumeStage: DispatchStage<SuppressedDispatch, never> = async (suppressed) => {
  const { args, tool, toolName, call, ctx, arm, proposedInputHash, requestHash } = suppressed;

  const input = call.input;

  const unavailableRun = await refuseUnavailableRun(suppressed, input);

  if (unavailableRun) return unavailableRun;

  // A state check runs only for a fresh proposal. A replay or a resume has a row, and the
  // state can change after the write, so the check would refuse a call that already ran.
  if (
    call.proposalRefusal !== null &&
    !(await stagingStore().readStaging({ runId: args.runId, toolCallId: args.toolCallId }))
  ) {
    const refusal = await call.proposalRefusal(ctx);

    if (refusal !== null) {
      recordRejection({
        dispatch: args,
        outcome: "invalid_input",
        reason: refusal,
        toolName,
        input: redactTraceInput(call),
      });

      return {
        kind: "invalid_input",
        result: { status: "invalid_input", toolName, message: refusal },
      };
    }
  }

  // Some tools resolve their tier from input (Calendar invites go up, `mcp.call` can go down).
  const riskTier = await call.effectiveRiskTier(ctx);

  // A built-in `mcp.call` reads its provider's rule, so the GitHub setting governs GitHub reads.
  // A call on one server tool reads the rule on that tool first (ADR-0130 amendment (c)).
  const policyTarget = await call.policyTarget(ctx);
  const policyIntegration = policyTarget.integration;
  const policy = await resolvePolicyDecision(args.userId, toolName, policyTarget);
  const policyMode = policy.mode;

  // Read once, and only when a caller needs them: the rule under `gated` and below `high`, or the
  // read route. A `mcp.call` read resolves the tool's identity.
  let cachedReadFacts: Promise<ReadFacts> | undefined;
  const readFacts = (): Promise<ReadFacts> => (cachedReadFacts ??= call.readFacts(ctx));

  // The class decides only under `gated` and below `high` (ADR-0130 decision 1).
  const ruleReadFacts =
    policyMode === "gated" && riskTier !== "high" ? await readFacts() : undefined;

  // The one approval decision (ADR-0130 amendment (c)): the rule and its reason come from one
  // call, so the card and the reason cannot disagree. The row keeps the reason.
  const ruleReason = approvalReasonOf({
    toolName,
    policy,
    policyTarget,
    riskTier,
    readFacts: ruleReadFacts,
    fullAutonomyKeeps: await call.fullAutonomyKeeps(ctx),
  });

  // Read only when a card would stage, so the normal path makes no read. Never waives a question,
  // a lasting effect, or a call on an unconfirmed descriptor (ADR-0136 decision 3).
  const fullAutonomy =
    !arm.forcesApproval &&
    ruleReason !== null &&
    ruleReason.fullAutonomyKeeps === undefined &&
    (await readFullAutonomy(args));

  // The one approval input of the route decision too (ADR-0124 amendment 2026-11-18).
  const requiresApproval = callRequiresApproval({
    staging: tool.staging,
    ruleGates: ruleReason !== null,
    fullAutonomy,
  });

  // A forced arm (`confirm`, `question`) has no reason: no setting removes its card.
  const reason = requiresApproval && !arm.forcesApproval ? ruleReason : null;

  const misrouted = await refuseMisroutedRead(suppressed, requiresApproval, readFacts);

  if (misrouted) return misrouted;

  // Before the upsert, so a deferred call leaves no row and no card. The serial lane stages it.
  if (requiresApproval && suppressed.deferIfGated) {
    suppressed.approval.reason = reason;

    return deferred();
  }

  if (fullAutonomy) {
    logger.info(
      { runId: args.runId, toolName, riskTier, threadId: args.approvalThreadId },
      "[dispatch] full autonomy waived the approval card",
    );
  }

  const { notifyAfterAt, expiresAt } = requiresApproval
    ? await approvalDeadlines(args.userId)
    : { notifyAfterAt: null, expiresAt: null };

  // A gated row keeps raw input, because resume executes it. An autonomous row stores it redacted.
  const redactedInput = call.redactedInput();
  const proposedInputForRow = !requiresApproval ? redactedInput : input;
  // Strict parse: resume executes this value, so a bad value must throw, not persist.
  const persistedProposedInput = jsonValueSchema.parse(proposedInputForRow);
  // Notifications read this column, never the raw `proposed_input`.
  const persistedDisplayInput = jsonValueSchema.parse(redactedInput);

  const upserted = await stagingStore().upsertStaging({
    userId: args.userId,
    runId: args.runId,
    stepId: args.stepId,
    toolCallId: args.toolCallId,
    toolName,
    // The provider, not `mcp`, so the card and the cause name it (ADR-0130 decision 4).
    integration: policyIntegration,
    riskTier,
    proposedInput: persistedProposedInput,
    displayInput: persistedDisplayInput,
    proposedInputHash,
    requestHash,
    requiresApproval,
    approvalReason: reason,
    status: "pending",
    notifyAfterAt,
    expiresAt,
  });

  let row = upserted.row;
  const insertedNew = upserted.wasInserted;

  // Two tools under one call id is a bug. Do not execute one against the other's row.
  if (!storedNameIsTool(row.toolName, toolName)) {
    throw new Error(
      `[dispatch] toolName mismatch on re-dispatch (run=${args.runId}, toolCallId=${args.toolCallId}, stored='${row.toolName}', got='${toolName}')`,
    );
  }

  let promotedPendingApproval = false;

  // Reclaim uses the complete live requirement, including policy for low/medium tools.
  // A pending row may gain a gate after a mode change, but it must never lose one.
  if (!insertedNew && row.status === "pending" && requiresApproval && !row.requiresApproval) {
    const promoted = await stagingStore().promotePendingApproval(row.id, {
      approvalReason: reason,
      riskTier,
      proposedInput: persistedProposedInput,
      displayInput: persistedDisplayInput,
      proposedInputHash,
      notifyAfterAt,
      expiresAt,
    });

    if (!promoted) {
      throw new Error(
        `[dispatch] pending approval promotion failed closed (run=${args.runId}, toolCallId=${args.toolCallId})`,
      );
    }

    row = promoted;
    promotedPendingApproval = true;
  }

  suppressed.approval.reason = row.approvalReason;

  switch (row.status) {
    case "pending":
      // A pending row can gain a gate but never lose one (ADR-0034, ADR-0088).
      if (row.requiresApproval) {
        return waitForStagingApproval(row, args, arm, insertedNew || promotedPendingApproval);
      }

      {
        const exhausted = await guardPassthroughBudget(row, tool, ctx);

        if (exhausted) return exhausted;
      }

      return executeAndCommit(row, call, ctx, { lease: stepLease(args), editedByUser: false });

    case "approved": {
      // Execute what the user approved from the row, never `args.input`, so a
      // re-dispatch cannot slip in an unapproved payload.
      const editedByUser = row.decidedInput !== null;
      const useInput = editedByUser ? row.decidedInput : row.proposedInput;
      // A user edit may break the schema. Fail the row instead of throwing.
      const { binding: rebound } = bindSavedInput(row, tool, useInput);

      if (!rebound.success) {
        return failApprovedInput(row, suppressed, rebound.error.issues);
      }

      {
        const exhausted = await guardPassthroughBudget(row, tool, ctx);

        if (exhausted) return exhausted;
      }

      return executeAndCommit(row, rebound.call, ctx, {
        lease: stepLease(args),
        editedByUser,
        ...(editedByUser ? { executedInput: rebound.call.input } : {}),
      });
    }

    case "rejected":
    case "expired":
    case "executed":
    case "failed":
      return replaySettledStaging(row, suppressed);

    default: {
      // Fail instead of throwing, so the boss gets a tool result. The cases above are exhaustive,
      // so `row.status` is `never` here; `String` prints whatever an out-of-contract row holds.
      const diagnostic = `dispatcher saw unexpected staging status '${String(row.status)}'`;
      const error = publicAppError("tool_execution_failed");
      recordRejection({
        dispatch: args,
        outcome: "failed",
        reason: diagnostic,
        toolName,
        input: storedTraceInput(tool, row.proposedInput),
      });

      return {
        kind: "failed",
        stagingId: row.id,
        error,
      };
    }
  }
};

/** An invalid approved edit closes its row and exposes only the registered public error. */
async function failApprovedInput(
  row: StagingRow,
  resolved: ResolvedDispatch,
  issues: readonly RejectionIssue[],
): Promise<DispatchResult> {
  const { args, toolName } = resolved;
  const ctx = dispatchContext(resolved);

  const error = publicAppError("tool_input_invalid");
  await commitAndPoke(row, ctx, {
    status: "failed",
    outcome: "failed",
    error,
    executedAt: new Date(),
  });
  // No execution, so no span. Trace it here.
  recordRejection({
    dispatch: args,
    outcome: "failed",
    reason: error.message,
    issues,
    toolName,
  });

  return {
    kind: "failed",
    stagingId: row.id,
    error,
  };
}

function replaySettledStaging(row: StagingRow, resolved: ResolvedDispatch): DispatchResult {
  const { args, tool, toolName } = resolved;
  const arm = STAGING_ARM[tool.staging];

  if (arm === null) throw new Error(`[dispatch] unexpected unstaged tool '${toolName}'`);

  switch (row.status) {
    case "rejected":
    case "expired":
      return settleWithoutExecution(arm, {
        dispatch: args,
        traceInput: storedTraceInput(tool, row.proposedInput),
        toolName,
        stagingId: row.id,
        input: row.proposedInput,
        status: row.status,
        reason: row.rejectReason,
        mayHaveRun: stagingMayHaveRun(row),
      });

    case "executed":
      // Replay the stored result. Keep the sanitize flag so the "may be incomplete" notice survives (ADR-0070 §1.1).
      return {
        kind: "executed",
        stagingId: row.id,
        toolResult: row.executeResult,
        effects: readPersistedToolEffects(row),
        editedByUser: row.decidedInput !== null,
        sanitized: row.executeSanitized,
        ...(row.decidedInput !== null ? { executedInput: row.decidedInput } : {}),
      };

    case "failed":
      return {
        kind: "failed",
        stagingId: row.id,
        // Old rows may hold raw exception text, so re-render from the catalog.
        error: publicAppErrorFromStored(row.executeError),
        ...(row.decidedInput !== null ? { executedInput: row.decidedInput } : {}),
      };

    case "pending":
    case "approved":
      throw new Error(`[dispatch] staging '${row.id}' is not settled`);
    default:
      return assertNever(row.status, "settled staging status");
  }
}

/** Schedule the notice and expiry without requiring the saved input to bind. */
async function waitForStagingApproval(
  row: StagingRow,
  args: ToolCallDispatchArgs,
  arm: GatedArmPolicy,
  newCard: boolean,
): Promise<DispatchResult> {
  // Poke only when the row first enters the approvals queue.
  if (newCard) emitReplicachePokes([args.userId], row.id);

  if (!row.notifiedAt) {
    const delayMs =
      row.notifyAfterAt instanceof Date ? row.notifyAfterAt.getTime() - Date.now() : 0;

    await scheduleApprovalNotificationJob({
      stagingId: row.id,
      userId: args.userId,
      delayMs,
      dispatchClaimedAt: row.dispatchClaimedAt,
    });
  }

  // Idempotent on the job id. The delay comes from the stored `expires_at`.
  {
    const expiryDelayMs =
      row.expiresAt instanceof Date ? row.expiresAt.getTime() - Date.now() : APPROVAL_EXPIRY_MS;

    await scheduleApprovalExpiryJob({
      stagingId: row.id,
      userId: args.userId,
      delayMs: expiryDelayMs,
    });
  }

  // The only place the approval kind is written (ADR-0099).
  return {
    kind: "staged",
    stagingId: row.id,
    wake: {
      kind: "hil",
      approvalId: row.id,
      approvalKind: arm.approvalKind,
      prompt: arm.wakePrompt(toolNameOfStored(row.toolName)),
    },
  };
}

const dispatchToolCallRoundAdapter: DispatchToolCallRoundAdapter = {
  dispatch: dispatchToolCall,
  dispatchUnlessGated: dispatchToolCallUnlessGated,
  forecastApproval: forecastToolApproval,
  readFullAutonomy,
  // Each lookup maps an old name as dispatch does, so an old call keeps its lane.
  executionLane(calledName) {
    const toolName = currentToolName(calledName);

    return toolName === null ? null : (getTool(toolName)?.executionLane ?? null);
  },
  artifactStreamMode(calledName) {
    const toolName = currentToolName(calledName);

    return toolName === null ? null : (getTool(toolName)?.artifactStream ?? null);
  },
};

/** Install the dispatcher as the call-round adapter at boot. */
export function registerDispatchToolCallRoundAdapter(): void {
  registerToolCallRoundAdapter(dispatchToolCallRoundAdapter);
}

export function undeclaredToolMessage(
  toolName: string,
  allowedIntegrations: readonly IntegrationSlug[] = [],
): string {
  const suggestion = integrationActionSuggestion(toolName, allowedIntegrations);

  if (!suggestion) return `Tool '${toolName}' is not declared`;

  // An old Alfred name maps to one path, and the list of Alfred's own tools would be long.
  const validActions =
    suggestion.validActions.length > 0
      ? `${suggestion.integration} exposes: ${suggestion.validActions.map((name) => `\`${name}\``).join(", ")}.`
      : suggestion.integration === "system"
        ? null
        : `${suggestion.integration} exposes no callable actions yet.`;

  const retry =
    suggestion.toolName === null
      ? null
      : suggestion.inputWasQualified
        ? `Use '${suggestion.toolName}' instead.`
        : `Tools use their full path, like '${suggestion.toolName}'.`;

  // With no exact name, the search top hit can be a write the model did not
  // mean, so the hint tells it to choose by intent.
  const loadHint = suggestion.toolName
    ? `Call system.load_tool with name '${suggestion.toolName}' first,`
    : `Call system.search_tools for '${suggestion.integration}', then call the candidate that matches your intent by its exact name. The search loads its top registered hit, and any other candidate loads when you first call it.`;

  return [
    `Tool '${toolName}' is not declared.`,
    validActions,
    retry,
    loadHint,
    suggestion.toolName === null ? null : `then retry '${suggestion.toolName}'.`,
    "Do not ask the user to load a tool.",
  ]
    .filter((part): part is string => part !== null)
    .join(" ");
}

function integrationActionSuggestion(
  input: string,
  allowedIntegrations: readonly IntegrationSlug[],
): {
  integration: IntegrationSlug;
  toolName: ToolName | null;
  validActions: readonly string[];
  inputWasQualified: boolean;
} | null {
  const admits = (integration: IntegrationSlug): boolean =>
    allowedIntegrations.length === 0 || allowedIntegrations.includes(integration);

  // An old name (`contacts.search`, `system.list_todos`) maps to its path (run-surface.md
  // decision 16). The model can copy one from an old transcript.
  const renamed = currentToolName(input);

  if (renamed !== null && renamed !== input) {
    const integration = integrationFromToolName(renamed);

    if (!admits(integration)) return null;

    return {
      integration,
      toolName: renamed,
      validActions: integration === "system" ? [] : INTEGRATION_TOOLS[integration],
      inputWasQualified: true,
    };
  }

  const qualified = parseQualifiedToolName(input);

  if (qualified) {
    const { integration, action } = qualified;

    if (integration === "system") return null;

    if (!admits(integration)) return null;

    const names: readonly ToolName[] = INTEGRATION_TOOLS[integration];
    const toolName = closestToolName(action, names);

    return { integration, toolName, validActions: names, inputWasQualified: true };
  }

  // A bare slug (`calendar`): the action was in the rejected args, so list the integration's tools.
  if (isIntegrationSlug(input) && input !== "system") {
    if (!admits(input)) return null;

    // No tools: a hint would loop the boss through discovery for nothing.
    if (INTEGRATION_TOOLS[input].length === 0) return null;

    return {
      integration: input,
      toolName: null,
      validActions: INTEGRATION_TOOLS[input],
      inputWasQualified: false,
    };
  }

  // A bare action (`listDeployments`): the one tool outside `system` whose words match it.
  const inputWords = pathWords(input).join(" ");

  const matches = INTEGRATION_SLUGS.flatMap((integration): ToolName[] =>
    integration === "system" || !admits(integration)
      ? []
      : INTEGRATION_TOOLS[integration].filter(
          (name) => toolActionWords(name).join(" ") === inputWords,
        ),
  );

  if (matches.length !== 1) return null;

  const toolName = matches[0];

  if (!toolName) return null;

  const integration = integrationFromToolName(toolName);

  return {
    integration,
    toolName,
    validActions: INTEGRATION_TOOLS[integration],
    inputWasQualified: false,
  };
}

/**
 * `integrations.<slug>.<action>`, or `<slug>.<action>` with no root, split into the slug and the
 * rest. A name with no known slug gives `null`.
 */
function parseQualifiedToolName(
  toolName: string,
): { integration: IntegrationSlug; action: string } | null {
  const segments = toolName.split(".");
  const [slug, ...rest] = segments[0] === "integrations" ? segments.slice(1) : segments;

  if (!slug || rest.length === 0 || !isIntegrationSlug(slug)) return null;

  const action = rest.join(".");

  return action ? { integration: slug, action } : null;
}

/**
 * Tokens that mean "list many". Token overlap alone would send
 * `listThreads` to `getThread`; `search` is the right hint.
 */
const ENUMERATION_TOKENS = new Set(["list", "find", "all", "search"]);

/** The tool of `names` whose action words best match `input`, or `null` with no match. */
function closestToolName(input: string, names: readonly ToolName[]): ToolName | null {
  if (names.length === 0) return null;

  if (names.length === 1) return names[0] ?? null;

  const inputTokens = pathWords(input);
  const joined = inputTokens.join(" ");
  const exact = names.find((name) => toolActionWords(name).join(" ") === joined);

  if (exact) return exact;

  const search = names.find((name) => toolActionWords(name).join(" ") === "search");

  if (search && inputTokens.some((t) => ENUMERATION_TOKENS.has(t))) return search;

  let best: { name: ToolName; score: number } | null = null;

  for (const name of names) {
    const words = toolActionWords(name);
    const action = words.join("_");
    const actionTokenSet = new Set(words);
    const common = inputTokens.filter((token) => actionTokenSet.has(token)).length;

    const substring =
      action.includes(joined.replaceAll(" ", "_")) || joined.replaceAll(" ", "_").includes(action)
        ? 1
        : 0;

    const score = common * 10 + substring * 5 - Math.abs(action.length - joined.length) / 10;

    if (!best || score > best.score) best = { name, score };
  }

  return best && best.score > 0 ? best.name : null;
}

/**
 * The effects the live call committed with its result. A row from before the column reads NULL.
 * A row that does not parse loses only its effects: the replay still returns the result.
 */
function readPersistedToolEffects(row: Pick<StagingRow, "id" | "executeEffects">): ToolEffects {
  if (row.executeEffects === null) return NO_TOOL_EFFECTS;
  const parsed = toolEffectsSchema.safeParse(row.executeEffects);

  if (parsed.success) return parsed.data;
  logger.warn(
    { event: "tool_effects_unparseable", stagingId: row.id, issues: parsed.error.issues },
    "Stored tool effects do not parse; replaying without them",
  );

  return NO_TOOL_EFFECTS;
}

/**
 * Run a tool inside a `tool:<name>` Langfuse span. I/O is recorded only when
 * `LANGFUSE_CAPTURE_IO` is on. Errors close the span and rethrow.
 */
async function executeToolWithSpan(
  call: BoundToolCall,
  ctx: ToolExecuteContext,
): Promise<ToolExecution> {
  const { tool } = call;

  const span = toolSpanStarter({
    runId: ctx.runId,
    toolName: tool.name,
    toolCallId: ctx.toolCallId,
    userId: ctx.userId,
    caller: callerLabel(ctx.caller),
    stepId: ctx.stepId,
    // Always redacted: a span is never a resume payload.
    input: call.redactedInput(),
    startedAt: new Date(),
  });

  try {
    const execution = await call.execute(ctx);
    const truncation = execution.spanFacts.passthroughTruncation;
    const outcome = executedResultOutcome(tool.name, execution.output);

    // ADR-0074: record passthrough truncation in span metadata, which is kept even with I/O capture off.
    const thermometer = truncation
      ? passthroughTruncationTelemetry(tool.name, ctx.runId, truncation)
      : null;

    if (thermometer) {
      logger.info(
        { event: "passthrough_truncation", ...thermometer },
        "Passthrough result truncated",
      );
    }

    if (outcome !== "succeeded") {
      // A returned failure is not a span success. The status is a code, so it holds no PII.
      const status = getStringPath(execution.output, "status") ?? "ok: false";
      span.error(`${tool.name} returned ${outcome} (status ${status})`);
    } else if (thermometer || execution.spanFacts.metadata) {
      span.success(execution.output, {
        ...execution.spanFacts.metadata,
        ...(thermometer ? { thermometer: toJsonValue(thermometer) } : {}),
      });
    } else {
      span.success(execution.output);
    }

    return execution;
  } catch (err) {
    span.error(safeErrorDiagnostic(err));
    throw err;
  }
}

/**
 * ADR-0074 per-run passthrough ceiling. Over it, commit a visible
 * `budget_exhausted` result instead of executing, so the boss stops paging.
 * Returns `null` when the call may run.
 */
async function guardPassthroughBudget(
  row: StagingRow,
  tool: ReturnType<typeof getTool> & object,
  ctx: ToolExecuteContext,
): Promise<DispatchResult | null> {
  if (!tool.availability?.passthrough) return null;
  const priorCalls = await countRunPassthroughCalls(ctx.runId);

  if (priorCalls < PASSTHROUGH_PER_RUN_CEILING) return null;
  const envelope = passthroughBudgetExhausted(priorCalls);
  const persistedEnvelope = jsonValueSchema.parse(envelope);
  // Minted here, not by the tool, so there is nothing to sanitize.
  await commitAndPoke(row, ctx, {
    status: "executed",
    outcome: "succeeded",
    result: persistedEnvelope,
    sanitized: false,
    effects: NO_TOOL_EFFECTS,
    executedAt: new Date(),
  });

  return {
    kind: "executed",
    stagingId: row.id,
    toolResult: persistedEnvelope,
    effects: NO_TOOL_EFFECTS,
    editedByUser: false,
  };
}

/**
 * Commit a terminal staging write, then poke. A poke before the commit shows a
 * stale row. Autonomous rows are never in the approvals queue, so no poke.
 */
async function commitAndPoke(
  row: StagingRow,
  ctx: ToolExecuteContext,
  commit: StagingCommit,
): Promise<void> {
  const committed = await stagingStore().commitStaging(
    row.id,
    { status: row.status, outcome: row.outcome, dispatchClaimedAt: row.dispatchClaimedAt },
    commit,
  );

  if (!committed) {
    // The row moved on without this attempt, for example a zombie after a restage or "Run again".
    logger.warn(
      { runId: ctx.runId, stagingId: row.id, status: commit.status },
      "[dispatch] staging commit lost; the row keeps its current state",
    );

    return;
  }

  if (row.requiresApproval) emitReplicachePokes([ctx.userId], row.id);
}

/**
 * Send a claimed `unsafe` call that has no result back to the user as a new approval card.
 * An `approved` row asks again with the input the user approved. A `pending` autonomous row stored
 * its input redacted, so it asks with the live call input, which a reclaim re-sends unchanged.
 */
async function restageInterruptedCall(
  row: StagingRow,
  resolved: ResolvedDispatch,
): Promise<InterruptedRestageResult> {
  const { args, tool, toolName } = resolved;

  // Autonomous rows stored redacted input. The step supplies their original raw call.
  const { input, binding } =
    row.status === "approved"
      ? bindSavedInput(row, tool, row.decidedInput ?? row.proposedInput)
      : { input: args.input, binding: tool.bind(args.input) };

  const restage = await stagingStore().restageInterrupted(row.id, stepLease(args), {
    // A deploy can invalidate the old input. Keep its saved tier and redacted display in that
    // case. Raw JSON is only for the card; execute still requires the current tool schema.
    riskTier: row.riskTier,
    proposedInput: jsonValueSchema.parse(binding.success ? binding.call.input : input),
    displayInput: jsonValueSchema.parse(
      binding.success ? binding.call.redactedInput() : row.displayInput,
    ),
    ...(await approvalDeadlines(args.userId)),
  });

  if (restage.kind === "restaged") {
    logger.warn(
      { runId: args.runId, stagingId: row.id, toolName },
      "[dispatch] an unsafe call started and did not finish; asking the user before it runs again",
    );
  }

  return restage;
}

/**
 * Close the row of a call that a cancel fenced off, and return the fenced result. A claimed row
 * (a cancel during a restage) may have reached the provider, so its result says so.
 */
async function closeFencedRow(row: StagingRow, ctx: ToolExecuteContext): Promise<DispatchResult> {
  await commitAndPoke(row, ctx, {
    status: "failed",
    outcome: "refused",
    error: publicAppError("run_cancelled"),
    executedAt: new Date(),
  });

  return {
    kind: "fenced",
    stagingId: row.id,
    result: synthesizeCancelledByFence(stagingMayHaveRun(row)),
  };
}

async function executeAndCommit(
  row: StagingRow,
  call: BoundToolCall,
  ctx: ToolExecuteContext,
  opts: { lease: DispatchStepLease; editedByUser: boolean; executedInput?: unknown },
): Promise<DispatchResult> {
  // Second fence read, for a cancel that landed during dispatch. The row exists
  // now, so close it instead of leaving it pending.
  const fence = await stagingStore().readCancellationFence(opts.lease.runId);

  if (fence.generation > opts.lease.fence.generation) return closeFencedRow(row, ctx);

  // The row that the commits below expect. After a claim it carries the claim time.
  let runRow = row;

  // Mark an `unsafe` call as started, so a crash from here on cannot run it again unasked. A safe
  // tool skips the claim, so the MCP broker's `dispatching` contract does not change.
  if (call.tool.replay === "unsafe") {
    const claimedAt = new Date();

    const claim = await stagingStore().claimDispatch(row.id, opts.lease, claimedAt);

    // A cancel that landed after the fence read above.
    if (claim === "fenced") return closeFencedRow(row, ctx);

    // Throw, do not write the row. On `lease_lost` the row belongs to the attempt that won, and
    // the step commit's ownership guard skips this attempt as superseded. On `run_ended` the run
    // ended without a cancel, and the guard skips this attempt too. `not_claimable` under a live
    // lease fails the run: the row left the runnable state, so the run fails closed.
    if (claim !== "claimed") {
      throw new Error(
        `[dispatch] ${call.tool.name} not run: dispatch claim ${claim} (run=${opts.lease.runId}, staging=${row.id}, attempt=${opts.lease.attempt})`,
      );
    }

    // The commit fences on this claim time. If this attempt becomes a zombie, a restage and
    // "Run again" clear or replace the claim, so its late commit cannot overwrite the new run.
    runRow = { ...row, dispatchClaimedAt: claimedAt };
  }

  let execution: ToolExecution;

  try {
    // The MCP broker mints its ledger row 1:1 with this staging row.
    execution = await executeToolWithSpan(call, {
      ...ctx,
      stagingId: row.id,
      providerRef: {
        read: () => stagingStore().readProviderRef(row.id),
        record: (ref) => stagingStore().recordProviderRef(row.id, ref),
      },
    });
  } catch (err) {
    // ADR-0070 §1.3: map to a public error, so raw exception text never persists.
    const error = classifyToolFailure(err, call.tool.integration);
    logger.error(
      { err, event: "tool_execution_failed", toolName: call.tool.name, runId: ctx.runId },
      error.message,
    );
    await commitAndPoke(runRow, ctx, {
      status: "failed",
      outcome: "failed",
      error,
      executedAt: new Date(),
      hostCalls: hostCallRecord(ctx),
    });

    return {
      kind: "failed",
      stagingId: row.id,
      error,
      ...(opts.executedInput !== undefined ? { executedInput: opts.executedInput } : {}),
    };
  }

  const now = new Date();

  // ADR-0070 §1.1: sanitize before the value reaches the row or the transcript.
  const sanitizedResult = sanitizeToolResult(execution.output);
  const persistedResult = toJsonValue(sanitizedResult.value);
  const didSanitize = sanitizedResult.removed > 0 || sanitizedResult.collisions > 0;

  if (didSanitize) {
    logger.warn(
      `[dispatch] sanitized ${sanitizedResult.removed} poison code unit(s)` +
        `${sanitizedResult.collisions > 0 ? `, ${sanitizedResult.collisions} key collision(s)` : ""}` +
        ` from ${call.tool.name} result`,
    );
  }

  // ADR-0124 amendment 2026-11-18 (b): a script read gets the whole sanitized response, up to the
  // host's delivery cap. The check runs before the commit, so the row saves the named failure,
  // not a result that the guest never gets, and a replay returns the same failure.
  if (ctx.runContext.readPath === "code_run_host") {
    const bytes = jsonBytes(persistedResult);

    if (bytes > HOST_READ_DELIVERY_MAX_BYTES) {
      const error = scriptReadTooLarge(bytes);

      await commitAndPoke(runRow, ctx, {
        status: "failed",
        outcome: "failed",
        error,
        executedAt: now,
        hostCalls: hostCallRecord(ctx),
      });

      return { kind: "failed", stagingId: row.id, error };
    }
  }

  // Possibly delivered without confirmation, so the repeat barrier must see `unknown`. A result that
  // reports its own failure is `failed`, as the chat trail shows it.
  const outcome = executedResultOutcome(call.tool.name, persistedResult);
  await commitAndPoke(runRow, ctx, {
    status: "executed",
    outcome,
    result: persistedResult,
    sanitized: didSanitize,
    effects: execution.effects,
    executedAt: now,
    hostCalls: hostCallRecord(ctx),
  });

  return {
    kind: "executed",
    stagingId: row.id,
    toolResult: persistedResult,
    effects: execution.effects,
    editedByUser: opts.editedByUser,
    sanitized: didSanitize,
    ...(opts.executedInput !== undefined ? { executedInput: opts.executedInput } : {}),
  };
}

async function executeFastPath(
  call: BoundToolCall,
  ctx: ToolExecuteContext,
): Promise<DispatchResult> {
  const { tool } = call;

  try {
    const execution = await executeToolWithSpan(call, ctx);

    // A host-read record has no row to hang off without a staging row, so it fails closed.
    if (hostCallRecord(ctx)) {
      throw new Error(`[dispatch] ${tool.name} made host reads on the fast path`);
    }

    // ADR-0070 §1.1: the fast path result also reaches the transcript.
    const sanitized = sanitizeToolResult(execution.output);
    const jsonResult = toJsonValue(sanitized.value);
    const didSanitize = sanitized.removed > 0 || sanitized.collisions > 0;

    if (didSanitize) {
      logger.warn(
        `[dispatch] sanitized ${sanitized.removed} poison code unit(s)` +
          `${sanitized.collisions > 0 ? `, ${sanitized.collisions} key collision(s)` : ""}` +
          ` from ${tool.name} result`,
      );
    }

    return {
      kind: "executed",
      stagingId: null,
      toolResult: jsonResult,
      effects: execution.effects,
      editedByUser: false,
      sanitized: didSanitize,
    };
  } catch (err) {
    // ADR-0070 §1.3: raw exception text never reaches the model.
    const error = classifyToolFailure(err, tool.integration);
    logger.error(
      { err, event: "tool_execution_failed", toolName: tool.name, runId: ctx.runId },
      error.message,
    );

    return {
      kind: "failed",
      stagingId: null,
      error,
    };
  }
}

interface SynthesizeRejectionArgs {
  toolName: ToolName;
  proposedInput: unknown;
  reason: string;
  mayHaveRun?: boolean;
}

/** Refusal for a call whose identical effect is still `unknown`. Same shape the MCP broker returns. */
function synthesizeBlockedByUnknownEffect(): UnknownEffectEnvelope {
  return unknownEffectEnvelopeSchema.parse({
    status: "unknown",
    retry: "blocked",
    message:
      "An identical request was already dispatched and may have been delivered without confirmation. " +
      "It will not be repeated until its outcome is confirmed or explicitly superseded. " +
      "Check the target's state instead of retrying.",
  });
}

/** `mayHaveRun`: an earlier attempt claimed the call, so it may have reached the provider. */
function synthesizeCancelledByFence(mayHaveRun: boolean): CancellationEnvelope {
  return cancellationEnvelopeSchema.parse({
    status: "cancelled",
    retry: "never",
    message: mayHaveRun
      ? "The run was cancelled after this call started. It may have already run. It will not be " +
        "repeated; do not re-issue it. Check the target state instead."
      : "The run was cancelled while this call was pending. It did not run and " +
        "will not be repeated; do not re-issue it.",
  });
}

function synthesizeRejection(args: SynthesizeRejectionArgs): RejectedToolResult {
  return {
    status: "rejected_by_user",
    toolName: args.toolName,
    proposedInput: args.proposedInput,
    reason: args.mayHaveRun
      ? `This call may have already run. Do not run it again or send a corrected or reworded call. Check the target state instead. ${args.reason}`
      : args.reason,
    retryPolicy: "do_not_retry_identical",
    ...(args.mayHaveRun ? { mayHaveRun: true } : {}),
  };
}

/**
 * Result for a rejected or expired row. A write reads as a rejection, a
 * question as `unanswered` (ADR-0099).
 */
function settleWithoutExecution(
  arm: GatedArmPolicy,
  args: {
    dispatch: ToolCallDispatchArgs;
    /** The trace's input. `undefined` when a stored input no longer parses. */
    traceInput: RedactedToolInput | undefined;
    toolName: ToolName;
    stagingId: string | null;
    /** The input that the user rejected, as it was proposed. */
    input: unknown;
    status: PriorRejectionStatus;
    reason: string | null;
    mayHaveRun?: boolean;
  },
): DispatchResult {
  const reason =
    args.status === "expired" ? "auto-expired" : (args.reason ?? arm.rejectedWithoutReason);

  recordRejection({
    dispatch: args.dispatch,
    outcome: "rejected",
    reason,
    toolName: args.toolName,
    input: args.traceInput,
  });

  if (arm.settled === "unanswered") {
    return {
      kind: "unanswered",
      stagingId: args.stagingId,
      result: synthesizeUnansweredQuestions({
        toolName: args.toolName,
        input: args.input,
        reason: args.status === "expired" ? "expired" : "dismissed",
      }),
    };
  }

  return {
    kind: "rejected",
    stagingId: args.stagingId,
    result: synthesizeRejection({
      toolName: args.toolName,
      proposedInput: args.input,
      reason,
      mayHaveRun: args.mayHaveRun === true,
    }),
  };
}

/**
 * Result for a dismissed or expired question card (ADR-0099). Retry suppression
 * blocks an identical repeat; the message stops a reworded one.
 */
function synthesizeUnansweredQuestions(args: {
  toolName: ToolName;
  input: unknown;
  reason: Exclude<AskUserUnansweredReason, "no_answers">;
}): UnansweredQuestionsToolResult {
  const parsed = questionToolInput.safeParse(args.input);
  const questions = parsed.success ? parsed.data.questions : [];

  const what =
    args.reason === "expired"
      ? "The user did not answer these questions before the card expired."
      : "The user dismissed these questions without answering.";

  return {
    status: "unanswered",
    toolName: args.toolName,
    reason: args.reason,
    questions,
    message:
      `${what} Do not ask them again, in these words or in others. Continue the task on a ` +
      "reasonable assumption, state that assumption to the user in one sentence, and invite a " +
      "correction.",
    retryPolicy: "do_not_retry_identical",
  };
}

/**
 * Bind a stored `proposed_input` for the trace only. A row written before a schema change may no
 * longer parse; then the trace keeps no input, because only a parsed input has a redaction path.
 */
function storedTraceInput(tool: RegisteredTool, stored: unknown): RedactedToolInput | undefined {
  const binding = tool.bind(stored);

  return binding.success ? redactTraceInput(binding.call) : undefined;
}
