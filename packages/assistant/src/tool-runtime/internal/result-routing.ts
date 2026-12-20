import type { TranscriptMessage } from "@alfred/ai";
import {
  assertNever,
  boundForModel,
  CODE_RUN_TOOL,
  getStringPath,
  isActionTool,
  isJsonObject,
  isRecord,
  isUnknownEffectEnvelope,
  toJsonValue,
  type ChatConnectNudge,
  type JsonValue,
  type ResultTruncation,
  withHandle,
} from "@alfred/contracts";

import type { CompletedToolCall, ProposedToolCall, ToolCallRun } from "../index";
import {
  publicAppError,
  withRepair,
  type Fix,
  type PublicAppError,
} from "@alfred/contracts/app-errors";
import type { CardOutcome, RejectedToolResult, ToolCallDispatchResult } from "./adapter";
import { NO_TOOL_EFFECTS } from "./registry";
import { parkResult } from "./result-handles";
import { approvalCauseFact, type ApprovalCauseFact } from "../approval-rule";
import type { ToolResultPart } from "ai";

export type TerminalToolCallDispatchResult = Exclude<ToolCallDispatchResult, { kind: "staged" }>;

/**
 * The transcript message of one call. An executed result of a chat turn on the script read path
 * may get a handle first (`parkResult`), so the model can read its whole copy in a later script.
 */
export async function toolResultMessage(
  call: ProposedToolCall,
  result: TerminalToolCallDispatchResult,
  run: ToolCallRun,
): Promise<TranscriptMessage> {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: await dispatchResultToToolOutput(call, result, run),
      },
    ],
  };
}

async function dispatchResultToToolOutput(
  call: ProposedToolCall,
  result: TerminalToolCallDispatchResult,
  run: ToolCallRun,
): Promise<Extract<ToolResultPart["output"], { type: "json" | "error-json" }>> {
  switch (result.kind) {
    case "executed":
      return {
        type: "json",
        value: toJsonValue({
          status: "executed",
          ...(await boundedResultFields(call, result.toolResult, run)),
          editedByUser: result.editedByUser,
          ...(result.sanitized
            ? {
                sanitized: true,
                notice:
                  "Non-text bytes were stripped from this result before storage; it may be incomplete.",
              }
            : {}),
          ...approvalCauseField(result),
        }),
      };
    case "failed":
      return {
        type: "error-json",
        value: boundedWithApprovalCause({ status: "failed", error: result.error }, result),
      };
    case "rejected":
      return {
        type: "json",
        value: boundedWithApprovalCause(result.result, result),
      };
    case "not_allowed": {
      // A connection refusal carries the same code and fix that execution would give
      // (run-surface.md §4 rule 4). A policy refusal keeps the plain envelope.
      return { type: "json", value: withCatalogFacts(result.result, floorFailure(result)) };
    }

    case "invalid_input":
      // A tool's own pre-staging check can refuse with a catalog error (`refuseProposal`).
      return { type: "json", value: withCatalogFacts(result.result, result.error) };

    case "unanswered":
    case "blocked":
    case "fenced":
    case "unknown_tool":
    case "inactive_tool":
    case "feature_disabled":
      return { type: "json", value: boundedEnvelope(result.result) };
    default:
      return assertNever(result, "tool call dispatch result");
  }
}

/**
 * A refusal envelope with its catalog code and fix beside it, when the failure has one
 * (run-surface.md §4 rule 4). The `status` stays, so every reader of the envelope keeps working.
 */
function withCatalogFacts(envelope: unknown, error: PublicAppError | undefined): JsonValue {
  const bounded = boundedEnvelope(envelope);

  if (!error || !isJsonObject(bounded)) return bounded;

  const { kind: fix, ...details } = error.fix;

  return toJsonValue({ ...bounded, refused: error.code, fix, ...details });
}

/** A card's cause and its settings, for the model to name (ADR-0130 decision 4). */
function approvalCauseField(result: CardOutcome): { approvalCause?: ApprovalCauseFact } {
  return result.approvalCause ? { approvalCause: approvalCauseFact(result.approvalCause) } : {};
}

/** The model envelope of a card result that is not `executed`. */
type CardEnvelope = RejectedToolResult | { status: "failed"; error: PublicAppError };

/** The bounded envelope with the cause beside its fields. An envelope is always a record. */
function boundedWithApprovalCause(envelope: CardEnvelope, result: CardOutcome): JsonValue {
  const bounded = boundedEnvelope(envelope);

  if (!result.approvalCause || !isJsonObject(bounded)) return bounded;

  return toJsonValue({ ...bounded, ...approvalCauseField(result) });
}

/**
 * The tool result under the one size rule (ADR-0130 decision 5), with its truncation note beside it.
 * A stored result gives its handle, and a cut note points at it.
 */
async function boundedResultFields(
  call: ProposedToolCall,
  toolResult: unknown,
  run: ToolCallRun,
): Promise<{ result: JsonValue; truncation?: ResultTruncation; handle?: string }> {
  const whole = toJsonValue(toolResult);
  const bounded = boundForModel(whole);

  const handle = await parkResult({
    run,
    call,
    toolResult: whole,
    modelCopyCut: bounded.truncation !== undefined,
  });

  if (!bounded.truncation) {
    return handle ? { result: bounded.value, handle } : { result: bounded.value };
  }

  return handle
    ? { result: bounded.value, truncation: withHandle(bounded.truncation, handle), handle }
    : { result: bounded.value, truncation: bounded.truncation };
}

/** An envelope under the one size rule. A cut record carries its note as a field. */
function boundedEnvelope(envelope: unknown): JsonValue {
  const bounded = boundForModel(toJsonValue(envelope));

  if (!bounded.truncation) return bounded.value;

  // A record carries the note as a field. Any other value goes under `value`, so the note stays.
  return isJsonObject(bounded.value)
    ? toJsonValue({ ...bounded.value, truncation: bounded.truncation })
    : toJsonValue({ value: bounded.value, truncation: bounded.truncation });
}

const INCOMPLETE_ACTION_STATUSES = new Set([
  "error",
  "failed",
  "failure",
  "invalid",
  "invalid_input",
  "needs_clarification",
  "not_allowed",
  "not_found",
  "page_limit",
  "rejected",
  "rejected_by_user",
  // A possibly-delivered write logs as failed, never as a quiet success.
  "unknown",
  "unknown_tool",
  "wrong_kind",
]);

function executedResultIsIncomplete(value: unknown): boolean {
  if (!isRecord(value)) return false;

  if (value.ok === false || value.success === false) return true;
  const status = getStringPath(value, "status");

  return status !== undefined && INCOMPLETE_ACTION_STATUSES.has(status);
}

/**
 * The outcome of one executed attempt, from its returned result. The action record, the trace
 * span, and the chat trail all read it, so they report the same facts.
 * `unknown`: the write may have landed, and nothing confirmed it.
 */
export function executedResultOutcome(
  toolName: string,
  value: unknown,
): "succeeded" | "failed" | "unknown" {
  if (isUnknownEffectEnvelope(value)) return "unknown";

  // A script that did not complete returned its failure as a value (ADR-0124). Read failures
  // inside a completed script stay in its `reads` counts.
  if (toolName === CODE_RUN_TOOL) {
    return getStringPath(value, "status") === "completed" ? "succeeded" : "failed";
  }

  return isActionTool(toolName) && executedResultIsIncomplete(value) ? "failed" : "succeeded";
}

export function toolCallLogStatus(
  toolName: string,
  result: TerminalToolCallDispatchResult,
): "succeeded" | "failed" {
  // ADR-0099: an unanswered question is settled, not failed.
  if (result.kind === "unanswered") return "succeeded";

  if (result.kind !== "executed") return "failed";

  // A possibly-delivered write logs as failed, never as a quiet success.
  return executedResultOutcome(toolName, result.toolResult) === "succeeded"
    ? "succeeded"
    : "failed";
}

export function isNonExecutionFailure(result: TerminalToolCallDispatchResult): boolean {
  return (
    result.kind === "invalid_input" ||
    result.kind === "unknown_tool" ||
    result.kind === "inactive_tool" ||
    result.kind === "not_allowed" ||
    result.kind === "feature_disabled"
  );
}

export function completedToolCall<Call extends ProposedToolCall>(
  call: Call,
  result: TerminalToolCallDispatchResult,
): CompletedToolCall<Call> {
  const status = toolCallLogStatus(call.toolName, result);

  const value =
    result.kind === "executed"
      ? result.toolResult
      : result.kind === "failed"
        ? result.error
        : result.result;

  return {
    call,
    result: value,
    status,
    execution:
      result.kind === "executed" || result.kind === "unanswered"
        ? "completed"
        : result.kind === "failed" ||
            result.kind === "rejected" ||
            result.kind === "blocked" ||
            result.kind === "fenced"
          ? "failed"
          : "not_reached",
    sanitized: result.kind === "executed" && result.sanitized === true,
    nonExecution: status === "failed" && isNonExecutionFailure(result),
    connectNudges: connectNudgesFromDispatch(result),
    approvalCause:
      result.kind === "executed" || result.kind === "failed" || result.kind === "rejected"
        ? result.approvalCause
        : undefined,
    executedInput:
      result.kind === "executed" || result.kind === "failed" ? result.executedInput : undefined,
    verifiedRead: result.kind === "invalid_input" ? result.verifiedRead : undefined,
    effects: result.kind === "executed" ? result.effects : NO_TOOL_EFFECTS,
  };
}

/** A direct call gets its offers from its own failure. A script keeps them in its effects. */
function connectNudgesFromDispatch(result: TerminalToolCallDispatchResult): ChatConnectNudge[] {
  switch (result.kind) {
    case "failed":
      return connectNudgesFromFix(result.error.fix);
    case "not_allowed": {
      const error = floorFailure(result);

      return error ? connectNudgesFromFix(error.fix) : [];
    }

    case "executed":
      return [...(result.effects.connectNudges ?? [])];
    // A policy refusal, an input fault, or a card: none of these is repaired in Settings.
    case "blocked":
    case "feature_disabled":
    case "fenced":
    case "inactive_tool":
    case "invalid_input":
    case "rejected":
    case "unanswered":
    case "unknown_tool":
      return [];
    default:
      return assertNever(result, "terminal dispatch result");
  }
}

/**
 * One rule for direct calls and the host ledger. A reconnect needs the exact credential
 * that failed (ADR-0138 amendment 2026-12-07, decision 1).
 */
export function connectNudgesFromFix(fix: Fix): ChatConnectNudge[] {
  switch (fix.kind) {
    case "connect":
      return [{ action: "connect", integration: fix.integration }];
    case "reconnect":
      return fix.repair
        ? [{ action: "reconnect", integration: fix.integration, repair: fix.repair }]
        : [];
    case "retry":
    case "correct_input":
    case "call_directly":
    case "start_new_thread":
    case "change_setting":
    case "none":
      return [];
    default:
      return assertNever(fix, "failure fix");
  }
}

/** A connection refusal gets the same catalog code and fix before and during execution. */
export function floorFailure(
  result: Extract<TerminalToolCallDispatchResult, { kind: "not_allowed" }>,
): PublicAppError | undefined {
  const {
    unavailability,
    repair,
    result: { integration },
  } = result;

  switch (unavailability) {
    case "not_connected":
      return publicAppError("connection_required", { integration });
    case "needs_reauth":
    case "missing_scope": {
      // The floor can report needs_reauth for a credential that lacks a scope.
      const code =
        unavailability === "missing_scope" || repair?.need.kind === "scopes"
          ? "scope_required"
          : "reauth_required";

      const error = publicAppError(code, { integration });

      return repair ? withRepair(error, repair) : error;
    }

    case undefined:
    case "feature_disabled":
    case "not_allowed":
    case "requires_thread":
    case "wrong_caller":
      return undefined;
    default:
      return assertNever(unavailability, "tool unavailability code");
  }
}
