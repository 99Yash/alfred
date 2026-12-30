import {
  AlfredAgent,
  UNTRUSTED_TEXT_RULE,
  resolveEffectiveInputWindowTokens,
  route,
  toModelMessages,
  untrustedText,
  type TranscriptMessage,
  type UntrustedSource,
} from "@alfred/ai";
import {
  compactionThresholdTokens,
  escapeMarkupText,
  isInboundEventSource,
  isNonEmptyString,
  jsonObjectSchema,
  ianaTimezoneSchema,
  parseDocumentMetadata,
  parseIntegrationMentions,
  isIntegrationSlug,
  currentToolName,
  savedToolEntryList,
  savedToolNameList,
  storedWorkflowRevisionDefinitionSchema,
  workflowRequiredCapabilitySchema,
  type InboundEventSource,
  type GmailDocumentMetadata,
} from "@alfred/contracts";
import { db } from "@alfred/db";
import { documents } from "@alfred/db/schemas";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { toolNamesForIntegrations } from "@alfred/assistant/tool-runtime";
import { compactTranscript, compactWithRetry } from "../run-compaction";
import {
  estimateNextTurnInputTokens,
  estimateTranscriptTokens,
  shouldSkipCompaction,
} from "../run-compaction/tokens";
import { appendModelResponseMessages } from "../transcript-dedup";
import { publishEvent } from "@alfred/assistant/triggers";
import {
  NESTED_SEGMENT_INDEX,
  shouldPublishToolStarted,
  subAgentToolCardTarget,
  toolCardStarted,
  toolCardTerminal,
} from "./tool-card-events";
import { toolEventOutcome } from "./tool-event-outcome";
import { scratchpad } from "../scratchpad/index";
import { readIntegrationAvailability, readReceiptDocument } from "@alfred/assistant/connections";
import { formatDateGrounding } from "../grounding";
import { composeAgentInstructions } from "@alfred/ai/voice";
import { historyReaders } from "@alfred/assistant/tool-runtime/history-reads";
import { selfIdentityGrounding, settings } from "@alfred/assistant/settings";
import {
  foldToolSurfaceState,
  systemToolKernel,
  toolRuntimeForRun,
  toolSurfaceStateFields,
  type ToolRunIdentity,
} from "../tool-surface";
import { subAgentMetadataSchema, SUB_AGENT_WORKFLOW_SLUG } from "../sub-agent-metadata";
import {
  appendChildResultNotes,
  joinSpawnedChildren,
  type SpawnedChildrenJoin,
} from "../sub-agent-join";
import { appendSystemNote, runUserNoteSchema, withUserNoteChange } from "../transcript-notes";
import { isTerminalStatus } from "@alfred/contracts";
import type { Step, StepContext, StepResult, Workflow, WorkflowInput } from "../registry";
import { getRun } from "../run-summary";
import { pendingToolCallSchema, pendingToolCall } from "./pending-tool-call";
import {
  BRIEF_SYNTHESIS_LANDING_NOTE,
  BRIEF_TURN_CAP_MAX,
  openBriefTurnRetries,
} from "./turn-budgets";
import { checkWorkflowReadiness } from "./readiness-port";
import { logger } from "@alfred/logging";

// Sub-agents run on this workflow, so the slugs are one value.
export const USER_AUTHORED_BRIEF_WORKFLOW_SLUG = SUB_AGENT_WORKFLOW_SLUG;

/**
 * `ToolRunContext.outwardTools` of a sub-agent, saved in its metadata and its state. Absent on the
 * child of a chat turn, and on a child that an older server spawned: neither has a limit.
 */
const subAgentOutwardToolsSchema = savedToolNameList(100).optional();

const briefRunStateSchema = z
  .object({
    ...toolSurfaceStateFields,
    // Snapshotted on the first turn so the prompt prefix stays cache-stable (ADR-0053).
    connectedSummary: z.string().optional(),
    selfIdentity: z.string().optional(),
    // The user Note that the run knows. A change of it goes into the transcript.
    userNote: runUserNoteSchema.optional(),
    // Snapshotted so tool windows match the date grounding the boss saw.
    timezone: ianaTimezoneSchema.optional(),
    // Undefined only on legacy sub-agent runs.
    allowedTools: z.array(z.string()).optional(),
    outwardTools: subAgentOutwardToolsSchema,
    // A saved state can name a removed tool (ADR-0130 amendment (i)). The list max is the revision's.
    requiredCapabilities: savedToolEntryList(workflowRequiredCapabilitySchema, 50).optional(),
    pendingToolCalls: z.array(pendingToolCallSchema),
    subAgent: subAgentMetadataSchema.nullable(),
    inFlightTailStart: z.number().int().min(0),
    turnCount: z.number().int().min(0),
    /**
     * Billed input of the last boss turn; `dispatch-tools` adds the new tail to decide on
     * compaction (ADR-0035).
     */
    lastInputTokens: z.number().int().min(0).default(0),
    // Consecutive empties only; a productive turn resets it.
    emptyRetries: z.number().int().min(0).default(0),
    readinessDeferrals: z.number().int().min(0).default(0),
    // ADR-0130 amendment (i): the runtime joins each spawned child, because the model has no
    // await tool. The children whose outcome the boss already read.
    foldedChildRunIds: z.array(z.string()).default([]),
    /**
     * A completion that waits on a running child. `synthesize`: the boss answered, the runtime
     * dropped the answer, and the boss answers again with the child results. `stopped`: the
     * provider stopped the boss, and the run ends with that stop after the children end.
     */
    pendingCompletion: z
      .discriminatedUnion("kind", [
        z.object({ kind: z.literal("synthesize") }),
        z.object({ kind: z.literal("stopped"), reason: z.enum(["length", "content-filter"]) }),
      ])
      .optional(),
    /**
     * The runtime dropped an answer to give the boss its child results. The next model call may
     * go one past the turn cap, with no tools, so a child that finished at the cap cannot fail
     * the brief.
     */
    synthesisReserved: z.boolean().optional(),
  })
  .transform((state) => foldToolSurfaceState(state));

type BriefRunState = z.infer<typeof briefRunStateSchema>;

/**
 * The tool-run identity of one brief run. The boss-turn and dispatch steps both build it from here.
 * A chat-spawned child reports through its parent. Its chat address does not let it read or change
 * the chat, and its scratchpad is the parent run's.
 */
function briefToolRunIdentity(
  ctx: Pick<StepContext<BriefRunState>, "userId" | "runId">,
  state: BriefRunState,
): ToolRunIdentity {
  // The boss-turn step snapshots the zone before it builds an identity or stages a tool call.
  if (state.timezone === undefined) {
    throw new Error("[user-authored-brief] tool identity built before the timezone snapshot");
  }

  const run = {
    userId: ctx.userId,
    runId: ctx.runId,
    workflow: USER_AUTHORED_BRIEF_WORKFLOW_SLUG,
    scratchpadRunId: state.subAgent?.parentRunId ?? ctx.runId,
    // A sub-agent of a chat turn follows that thread's full-autonomy flag.
    approvalThreadId: state.subAgent?.chat?.threadId,
    timezone: state.timezone,
    allowedIntegrations: state.allowedIntegrations,
    // A checkpoint from before the rename holds old names, and the owner approved those tools.
    allowedTools: state.allowedTools?.flatMap((name) => currentToolName(name) ?? []),
    requiredCapabilities: state.requiredCapabilities,
  };

  return state.subAgent
    ? {
        ...run,
        caller: { subId: state.subAgent.subId },
        runContext: {
          caller: "sub_agent",
          interaction: "background",
          ...(state.outwardTools ? { outwardTools: state.outwardTools } : {}),
        },
      }
    : {
        ...run,
        caller: "boss",
        runContext: { caller: "boss", interaction: "background" },
      };
}

const COMPACT_TRANSCRIPT_STEP_ID = "compact-transcript";

const CHECK_READINESS_STEP_ID = "check-readiness";

const READINESS_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

/** Below this many chars of prior transcript, a compactor call costs more than it saves. */
const COMPACTION_MIN_PRIOR_CHARS = 20_000;

const TRIGGER_EVENT_EXCERPT_CHARS = 4_000;

// `buildBriefBossSystemPrompt` appends the date and connected catalog last, so tool grounding stays at
// the end.
const BOSS_SYSTEM_PROMPT_BASE = [
  "You are Alfred, the user's personal assistant agent. Be concise and practical — briefly state the next action before calling tools.",
  [
    "How you work:",
    "- Use integration tools for external data and actions. Each tool is named by its full path (for example integrations.contacts.search); never call a bare action name like search.",
    "- Use only tools that exist. Never invent a plausible-sounding tool name — pick the closest real tool over guessing, and never ask the user for a parameter (a repo, an account, a date) you can resolve or look up yourself.",
    "- If the needed exact tool is not visible, call system.search_tools for the capability; its best registered hit is already loaded, so issue the real call on the next turn. Use system.load_tool only for a different exact name, including mcp.call. Do not ask the user to load a tool.",
    '- Resolve relative or partial dates yourself from today\'s date (stated below) — "this week", "in October", "October 2026", "next Tuesday" — and never ask the user to clarify a date you can work out. For a calendar range, give the calendar tool explicit RFC3339 bounds.',
    "- Use system.read_user_context before answering questions or making judgments about the user's mail history by address, preferences, standing instructions, or personal context. Do not guess from generic memory when this tool can read Alfred's stored context.",
    "- Use alfred.run.agents.spawn for focused independent investigation. Before your final answer, Alfred waits for each sub-agent you spawned and gives you its result as a note; read sub-agent findings from scratch.<subId>.* and promote verified findings to shared.*. Never promise an out-of-turn notification when a sub-agent finishes — use its result, or report honestly that it could not complete.",
    "- When the user asks Alfred to track something they need to do, use alfred.todos.suggest with a concise imperative title and any source ids you know. This creates a rail todo suggestion; it does not execute the task.",
    "- A standing instruction (for example, stop surfacing a sender or a class of mail) is stored only in a live chat. If the user asks for one here, say so; do not claim it is stored.",
    "- When the user asks to dismiss or clear existing todos from a Gmail sender/thread, use alfred.todos.dismiss after resolving the sender email or thread id.",
    "- The connected-integrations list marks the calls that wait for the user's approval; the user confirms each one on its approval card. If a tool result says status is rejected_by_user, do not retry the identical proposal.",
    "- Attempt the closest real capability before declaring you can't, and never silently narrow the request — if a tool can't return part of what was asked (for example diff/line counts from a search), get it the right way (for example, read each hit of a search in full) or state plainly what you can and can't provide.",
    "- A live Google Sheet, Doc, or shareable link that already answers the request is a finished deliverable — stop there. Do not chase a downloadable PDF/PowerPoint/Excel export; reading a Google file in is text-only, and producing a downloadable binary is a capability you do not have.",
  ].join("\n"),
  [
    "Examples of the judgment above:",
    "- Asked about the user's open PRs → find the GitHub MCP server's pull request search with system.search_tools and call it through mcp.call for the user's open PRs. Do NOT invent a tool name, and do NOT ask which repo.",
    '- Asked about meetings "in October 2026" → list the events through the Google Calendar MCP server with explicit October-2026 bounds; never bounce a resolvable date back to the user.',
  ].join("\n"),
  "End the run with one user-facing summary message and no tool calls.",
].join("\n\n");

/** The system prompt of a background workflow run (the boss of a user-authored brief). The harness evals grade it. */
export function buildBriefBossSystemPrompt(
  grounding: string,
  connectedSummary: string,
  selfIdentity: string,
): string {
  return composeAgentInstructions({
    purpose: "assistant_response",
    role: BOSS_SYSTEM_PROMPT_BASE,
    rules: [UNTRUSTED_TEXT_RULE],
    grounding: [`The current date is ${grounding}.`, selfIdentity, connectedSummary],
  });
}

function buildSubAgentSystemPromptBase(subId: string): string {
  return [
    "You are Alfred's investigation specialist, working a focused brief to a real conclusion. You exist because this question needs more than a single lookup — a one-and-done answer is a failed investigation, whatever the subject is.",
    [
      "How you investigate:",
      "- Start from what the brief already gives you — names, ids, links, and any context handed down — and treat every assumption it carries (a role, a label, a category, a cause) as a claim to verify, not a fact. If what you find contradicts it, correct it.",
      "- Work the problem from several distinct angles before you conclude. One angle coming back thin or empty is a signal to try a different angle or a different source — never a reason to stop. What another angle means depends on the subject: different search terms, a connected service you haven't queried yet, the primary source behind a notification, an entity's own page, a related person, PR, thread, or document.",
      "- Keep every angle relevant to the brief. Depth is not tool spam: don't call GitHub for a person background brief, don't search the public web for a private PR you can read directly, and don't use an unrelated source just to make the investigation look broader.",
      "- When a result points at something richer — a link, a profile, a PR, a doc, a task, a thread — go into it (read the page, open the record) instead of stopping at the snippet or the summary.",
      "- Corroborate: a claim you can confirm from two independent sources is worth more than one you can't.",
      "- Do not spawn other agents. Use only tools that exist — never invent a tool name — and reach for the tool that directly advances the investigation.",
      // `parseScratchToolKey` rejects a literal or guessed id, so give the real one.
      `- Your sub-agent id is "${subId}". When you write findings, write them to scratch.${subId}.summary or a more specific scratch.${subId}.<path> key — always use "${subId}" as the sub-agent id in the key; never write a literal "<subId>" or any other value.`,
    ].join("\n"),
    "Know when to stop: once distinct angles stop yielding new signal, conclude. End with a concise summary of what you found, how confident you are, what you corrected or ruled out, and the one identifier, source, or access that would unlock more — never padding a thin result to sound fuller than it is.",
  ].join("\n\n");
}

export function buildSubAgentSystemPrompt(
  grounding: string,
  connectedSummary: string,
  selfIdentity: string,
  subId: string,
): string {
  return composeAgentInstructions({
    purpose: "source_faithful",
    role: buildSubAgentSystemPromptBase(subId),
    rules: [UNTRUSTED_TEXT_RULE],
    grounding: [`The current date is ${grounding}.`, selfIdentity, connectedSummary],
  });
}

type StoppedReason = Extract<
  NonNullable<BriefRunState["pendingCompletion"]>,
  { kind: "stopped" }
>["reason"];

/** The end of a brief that the provider stopped. Its output keeps the provider's stop reason. */
function stoppedBriefResult(
  state: BriefRunState,
  transcript: TranscriptMessage[],
  reason: StoppedReason,
): StepResult<BriefRunState> {
  return {
    kind: "done",
    state,
    transcript,
    output: { stoppedReason: reason },
    summary: `Stopped: ${reason}`,
  };
}

const bossTurnStep: Step<BriefRunState> = {
  id: "boss-turn",
  // One non-streaming model call can run minutes. A reclaim would pay for it twice.
  staleAfterMs: 6 * 60_000,
  async run(ctx) {
    const state: BriefRunState = { ...ctx.state };
    let transcript = [...ctx.transcript];
    const subAgent = state.subAgent;

    // A completion waits on a running child, and the wake lands here. The join makes no model
    // call, so it does not count a turn.
    const pending = state.pendingCompletion;

    if (pending) {
      const join = await joinBriefChildren(ctx, state);

      // The stop stays the result, so its child results do not go to a model. A synthesis keeps
      // the result of each child that finished, also when another child still runs.
      if (pending.kind === "synthesize")
        transcript = appendChildResultNotes(transcript, join.notes);

      if (join.park) return { kind: "interrupt", state, transcript, wake: join.park };
      state.pendingCompletion = undefined;

      if (pending.kind === "stopped") return stoppedBriefResult(state, transcript, pending.reason);

      state.synthesisReserved = true;
    }

    const landing = state.turnCount >= BRIEF_TURN_CAP_MAX;

    if (landing && !state.synthesisReserved) {
      throw new Error("turn_limit_exceeded");
    }

    if (landing) {
      logger.warn(
        { event: "brief_synthesis_landing", runId: ctx.runId, turnCount: state.turnCount },
        "Brief reached its turn cap with child results to give; one tool-less synthesis turn",
      );
    }

    state.timezone ??= await settings({ userId: ctx.userId }).timezone();
    const userNote = await historyReaders.read().userNoteGrounding(ctx.userId, state.timezone);

    if (state.selfIdentity === undefined) {
      // The user Note is frozen with the identity, so a change of it cannot change the prompt.
      state.selfIdentity = [selfIdentityGrounding(), userNote.text].filter(Boolean).join("\n\n");
      state.userNote = { pinned: userNote.front, told: userNote.front };
    }

    // A correction that came after the freeze reaches the model before this step decides.
    ({ transcript, userNote: state.userNote } = withUserNoteChange(
      transcript,
      state.userNote,
      userNote,
    ));

    // A retry starts from `transcript`, so the landing note enters the model input only once.
    const modelInput = landing
      ? appendSystemNote(transcript, BRIEF_SYNTHESIS_LANDING_NOTE)
      : transcript;

    // Count each model call, not each step.
    state.turnCount += 1;

    const grounding = formatDateGrounding(state.timezone);
    const availability = await readIntegrationAvailability(ctx.userId);
    const tools = toolRuntimeForRun(briefToolRunIdentity(ctx, state), availability);
    state.connectedSummary ??= await tools.connectedSummary();

    if (!landing) await tools.preload(state, modelInput);

    const agent = new AlfredAgent({
      id: subAgent ? subAgent.subId : "boss",
      system: subAgent
        ? buildSubAgentSystemPrompt(
            grounding,
            state.connectedSummary,
            state.selfIdentity,
            subAgent.subId,
          )
        : buildBriefBossSystemPrompt(grounding, state.connectedSummary, state.selfIdentity),
      // The synthesis turn past the cap has no tools, so it must answer.
      tools: () => (landing ? {} : tools.forModel(state.activeTools)),
      model: subAgent ? route("subAgent").model() : route("boss").model(),
      attribution: {
        kind: "llm",
        userId: ctx.userId,
        runId: ctx.runId,
      },
    });

    const retries = openBriefTurnRetries(transcript);

    const result = await agent.turn({
      ctx,
      transcript: toModelMessages(modelInput),
      attribution: {
        stepId: ctx.idempotencyKey,
        attempt: ctx.attempt,
        role: subAgent ? "sub_agent" : "boss",
      },
    });

    // On invalid tool input the SDK adds its own tool result. `dispatch-tools` writes the real one,
    // and two results for one call make Anthropic return a 400.
    const stepCallIds = new Set(
      result.kind === "tool-calls" ? result.toolCalls.map((call) => call.toolCallId) : [],
    );

    const nextTranscript = appendModelResponseMessages(
      modelInput,
      result.raw.responseMessages,
      stepCallIds,
    );

    state.inFlightTailStart = modelInput.length;
    state.lastInputTokens = result.usage.inputTokens ?? 0;

    if (result.kind === "empty") {
      // The call succeeded with an empty stream, so `withFallback` cannot catch it.
      const retry = retries.afterEmptyCompletion(state);

      if (retry) {
        logger.warn(
          `[boss-turn] empty completion (finishReason:${result.finishReason}); retry ` +
            `${retry.attempt}/${retry.max} (run ${ctx.runId})`,
        );

        return retry.step;
      }

      throw new Error("boss_turn_empty_completion");
    }

    // The reserved pass is spent once the model gives a real result, and the empty streak ends.
    state.synthesisReserved = undefined;
    state.emptyRetries = 0;

    const stoppedReason =
      result.kind === "stopped" &&
      (result.reason === "length" || result.reason === "content-filter")
        ? result.reason
        : null;

    // The boss never ends while a child it spawned is not folded (ADR-0073). The join reads the
    // durable child rows at each completion. A sub-agent cannot spawn, so it has no children.
    if (!subAgent && (result.kind === "final" || stoppedReason)) {
      const join = await joinBriefChildren(ctx, state);

      if (stoppedReason) {
        // A stop keeps its result. The run waits for each running child, then ends with the stop.
        if (join.park) {
          state.pendingCompletion = { kind: "stopped", reason: stoppedReason };

          return { kind: "interrupt", state, transcript: nextTranscript, wake: join.park };
        }

        return stoppedBriefResult(state, nextTranscript, stoppedReason);
      }

      // Drop the answer, so a resumed park does not send a trailing assistant message.
      if (join.park) {
        state.pendingCompletion = { kind: "synthesize" };

        return {
          kind: "interrupt",
          state,
          transcript: appendChildResultNotes(transcript, join.notes),
          wake: join.park,
        };
      }

      if (join.notes.length > 0) {
        state.synthesisReserved = true;

        return {
          kind: "next",
          state,
          transcript: appendChildResultNotes(transcript, join.notes),
          nextStep: "boss-turn",
        };
      }
    }

    if (result.kind === "final") {
      const output = subAgent
        ? await writeSubAgentSummary({
            parentRunId: subAgent.parentRunId,
            subId: subAgent.subId,
            text: result.text,
          })
        : { text: result.text };

      return {
        kind: "done",
        state: { ...state, emptyRetries: 0 },
        transcript: nextTranscript,
        output,
        summary: result.text,
      };
    }

    if (result.kind === "tool-calls") {
      state.emptyRetries = 0;
      state.pendingToolCalls = result.toolCalls.map(
        (call): BriefRunState["pendingToolCalls"][number] => ({
          toolCallId: call.toolCallId,
          ...pendingToolCall(call.toolName, call.input),
        }),
      );

      return {
        kind: "next",
        state,
        transcript: nextTranscript,
        nextStep: "dispatch-tools",
      };
    }

    if (stoppedReason) return stoppedBriefResult(state, nextTranscript, stoppedReason);

    throw new Error(`boss_turn_stopped:${result.reason}`);
  },
};

/**
 * Join the children that this boss spawned and did not fold (ADR-0073). It records the folded
 * children in `state`. The caller decides where the notes go.
 */
async function joinBriefChildren(
  ctx: StepContext<BriefRunState>,
  state: BriefRunState,
): Promise<SpawnedChildrenJoin> {
  const join = await joinSpawnedChildren({
    parentRunId: ctx.runId,
    userId: ctx.userId,
    foldedChildRunIds: state.foldedChildRunIds,
  });

  state.foldedChildRunIds = join.foldedChildRunIds;

  return join;
}

/**
 * False when the parent run is terminal or missing; then a sub-agent card would arm a barrier
 * nothing releases.
 */
export async function parentRunStillOpen(parentRunId: string, userId: string): Promise<boolean> {
  const status = (await getRun(parentRunId, userId))?.status;

  return status !== undefined && !isTerminalStatus(status);
}

const dispatchToolsStep: Step<BriefRunState> = {
  id: "dispatch-tools",
  async run(ctx) {
    const state: BriefRunState = {
      ...ctx.state,
      pendingToolCalls: [...ctx.state.pendingToolCalls],
      activeTools: [...ctx.state.activeTools],
    };

    let transcript = [...ctx.transcript];

    // Stream this child's tool calls into the parent's chat turn (ADR-0073); null means no card.
    const chatTarget = await subAgentToolCardTarget(
      state.subAgent,
      ctx.runId,
      ctx.userId,
      parentRunStillOpen,
    );

    const round = await toolRuntimeForRun(briefToolRunIdentity(ctx, state)).dispatch({
      stepId: "dispatch-tools",
      fence: ctx.fence,
      attempt: ctx.attempt,
      calls: state.pendingToolCalls,
      transcript,
      activeNames: state.activeTools,
      onCallStarted: async (call, activeNames) => {
        if (chatTarget && shouldPublishToolStarted(activeNames, call.toolName)) {
          await publishEvent({
            untransacted: true,
            userId: ctx.userId,
            kind: "chat.tool",
            payload: toolCardStarted(chatTarget, call, NESTED_SEGMENT_INDEX),
          });
        }
      },
    });

    state.activeTools = round.activeNames;

    if (round.kind === "waiting") {
      return { kind: "interrupt", state, transcript, wake: round.wake };
    }

    for (const completion of round.calls) {
      if (!chatTarget) continue;
      await publishEvent({
        untransacted: true,
        userId: ctx.userId,
        kind: "chat.tool",
        payload: toolCardTerminal(chatTarget, completion.call, toolEventOutcome(completion), {
          segmentIndex: NESTED_SEGMENT_INDEX,
        }),
      });
    }

    transcript = round.transcript;
    state.pendingToolCalls = [];

    // Over the threshold, the boss compacts and a sub-agent fails back to its parent (ADR-0035).
    // Size the whole tail from `inFlightTailStart`, tool-call arguments included, not just the
    // results.
    const { subAgent } = state;
    const threshold = await resolvePressureThresholdTokens(subAgent !== null);

    const estimated = estimateNextTurnInputTokens({
      priorInputTokens: state.lastInputTokens,
      inFlightTail: transcript.slice(state.inFlightTailStart),
    });

    if (estimated <= threshold) {
      return {
        kind: "next",
        state,
        transcript,
        nextStep: "boss-turn",
      };
    }

    if (subAgent !== null) {
      // Sub-agents do not compact; the error goes to scratch so the boss can split the work again.
      await scratchpad({
        runId: subAgent.parentRunId,
        writer: { subId: subAgent.subId },
      }).write(`scratch.${subAgent.subId}.error`, {
        reason: "context_pressure_in_subagent",
        subId: subAgent.subId,
      });
      throw new Error("context_pressure_in_subagent");
    }

    return {
      kind: "next",
      state,
      transcript,
      nextStep: COMPACT_TRANSCRIPT_STEP_ID,
    };
  },
};

const compactTranscriptStep: Step<BriefRunState> = {
  id: COMPACT_TRANSCRIPT_STEP_ID,
  async run(ctx) {
    const state = ctx.state;
    const transcript = ctx.transcript;

    // No tail boundary yet; the next turn sets it.
    if (state.inFlightTailStart === 0) {
      return { kind: "next", state, nextStep: "boss-turn" };
    }

    const prior = transcript.slice(0, state.inFlightTailStart);
    const inFlightTail = transcript.slice(state.inFlightTailStart);

    // Skip a small prior, unless the tail itself causes the pressure.
    const priorChars = JSON.stringify(prior).length;
    const pressureThreshold = await resolvePressureThresholdTokens(false);

    const nextTurnInputTokens = estimateNextTurnInputTokens({
      priorInputTokens: state.lastInputTokens,
      inFlightTail,
    });

    if (
      shouldSkipCompaction({
        priorChars,
        minimumPriorChars: COMPACTION_MIN_PRIOR_CHARS,
        nextTurnInputTokens,
        pressureThresholdTokens: pressureThreshold,
      })
    ) {
      return { kind: "next", state, nextStep: "boss-turn" };
    }

    const result = await compactWithRetry(
      (attempt) =>
        compactTranscript({
          prior,
          inFlightTail,
          attribution: {
            userId: ctx.userId,
            runId: ctx.runId,
            stepId: COMPACT_TRANSCRIPT_STEP_ID,
            attempt: ctx.attempt,
            idempotencyKey: `${ctx.idempotencyKey}:compact-${attempt}`,
          },
        }),
      // Background: no user can stop it, and a backoff is affordable.
      { abortSignal: "none", delayBeforeRetryMs: (attempt) => attempt * 100 },
    );

    // The tail alone is over the threshold and cannot shrink further, so fail.
    const postTokens = estimateTranscriptTokens(result.transcript);

    if (postTokens > pressureThreshold) {
      throw new Error("context_overflow_post_compaction");
    }

    const nextState: BriefRunState = { ...state, inFlightTailStart: 0 };

    return {
      kind: "next",
      state: nextState,
      transcript: result.transcript,
      nextStep: "boss-turn",
    };
  },
};

/**
 * The authoring constraints are derived from the revision contract, so a new authoring constraint
 * also binds execution. Every key is optional: sub-agent runs carry only `allowedIntegrations`,
 * `outwardTools`, and `subAgent`, and legacy runs carry none. A malformed `subAgent` refuses the run.
 */
const briefRunMetadataSchema = storedWorkflowRevisionDefinitionSchema
  .pick({
    allowedIntegrations: true,
    allowedTools: true,
    requiredCapabilities: true,
  })
  .partial()
  .extend({
    outwardTools: subAgentOutwardToolsSchema,
    subAgent: subAgentMetadataSchema.optional(),
  });

type BriefRunMetadata = z.output<typeof briefRunMetadataSchema>;

async function resolvePressureThresholdTokens(isSubAgent: boolean): Promise<number> {
  const effectiveWindow = await resolveEffectiveInputWindowTokens({
    routes: isSubAgent ? [route("subAgent")] : [route("boss"), route("compactor")],
  });

  return compactionThresholdTokens(effectiveWindow);
}

export const userAuthoredBriefWorkflow: Workflow<BriefRunState, string, BriefRunMetadata> = {
  slug: USER_AUTHORED_BRIEF_WORKFLOW_SLUG,
  name: "User-authored brief",
  definitionVersion: 1,
  trigger: { kind: "manual" },
  initialStep: CHECK_READINESS_STEP_ID,
  closure: { kind: "none" },
  metadataSchema: briefRunMetadataSchema,
  initialState(input) {
    if (!input.brief) throw new Error("user-authored brief workflow requires a brief");
    const { allowedTools, outwardTools, requiredCapabilities, subAgent } = input.metadata;
    const allowedIntegrations = input.metadata.allowedIntegrations ?? [];

    const eventSeed =
      input.trigger.kind === "event" &&
      input.trigger.source &&
      isIntegrationSlug(input.trigger.source)
        ? [input.trigger.source]
        : [];

    const seededIntegrations = uniqueIntegrations([
      ...parseIntegrationMentions(input.brief, allowedIntegrations),
      ...eventSeed.filter((slug) => integrationAllowed(slug, allowedIntegrations)),
    ]);

    const preloadedTools = allowedTools ?? toolNamesForIntegrations(seededIntegrations);

    return {
      activeTools: allowedTools ?? [...systemToolKernel(), ...preloadedTools],
      preloadedTools,
      preloadApplied: allowedTools !== undefined,
      allowedIntegrations: [...allowedIntegrations],
      ...(allowedTools ? { allowedTools } : {}),
      ...(outwardTools ? { outwardTools } : {}),
      ...(requiredCapabilities ? { requiredCapabilities } : {}),
      pendingToolCalls: [],
      foldedChildRunIds: [],
      subAgent: subAgent ?? null,
      inFlightTailStart: 0,
      turnCount: 0,
      lastInputTokens: 0,
      emptyRetries: 0,
      readinessDeferrals: 0,
    };
  },
  async initialTranscript(input) {
    if (!input.brief) throw new Error("user-authored brief workflow requires a brief");
    const transcript: TranscriptMessage[] = [{ role: "user", content: input.brief }];
    const triggerEvent = await buildTriggerEventMessage(input);

    if (triggerEvent) transcript.push(triggerEvent);

    return transcript;
  },
  steps: {
    [CHECK_READINESS_STEP_ID]: {
      id: CHECK_READINESS_STEP_ID,
      async run(ctx) {
        const verdict = await checkWorkflowReadiness({ runId: ctx.runId, userId: ctx.userId });

        if (verdict.kind === "ready") {
          return {
            kind: "next",
            state: { ...ctx.state, readinessDeferrals: 0 },
            nextStep: "boss-turn",
          };
        }

        if (verdict.kind === "blocked") {
          return { kind: "blocked", state: ctx.state, output: { readiness: verdict.problems } };
        }

        const delay = READINESS_RETRY_DELAYS_MS[ctx.state.readinessDeferrals];

        if (delay === undefined) {
          throw new Error("Workflow readiness stayed unavailable after the bounded retry policy");
        }

        return {
          kind: "defer",
          state: { ...ctx.state, readinessDeferrals: ctx.state.readinessDeferrals + 1 },
          retryAt: new Date(Date.now() + delay),
          output: { reason: verdict.reason },
          reason: "provider_unhealthy",
        };
      },
    },
    "boss-turn": bossTurnStep,
    "dispatch-tools": dispatchToolsStep,
    [COMPACT_TRANSCRIPT_STEP_ID]: compactTranscriptStep,
  },
  stateSchema: briefRunStateSchema,
  // One child per (parentRunId, parentToolCallId) (#375). The spawn runs in the step body, so a
  // double-run step could otherwise spawn two paid children.
  dedupKey({ metadata: { subAgent } }) {
    return subAgent ? `sub:${subAgent.parentRunId}:${subAgent.parentToolCallId}` : null;
  },
};

async function writeSubAgentSummary(args: {
  parentRunId: string;
  subId: string;
  text: string;
}): Promise<{ text: string; scratchKey: string }> {
  const scratchKey = `scratch.${args.subId}.summary`;
  await scratchpad({ runId: args.parentRunId, writer: { subId: args.subId } }).write(scratchKey, {
    text: args.text,
  });

  return { text: args.text, scratchKey };
}

function uniqueIntegrations(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function integrationAllowed(slug: string, allowedIntegrations: readonly string[]): boolean {
  return allowedIntegrations.length === 0 || allowedIntegrations.includes(slug);
}

async function buildTriggerEventMessage(
  input: Pick<WorkflowInput, "userId" | "trigger">,
): Promise<TranscriptMessage | null> {
  const trigger = input.trigger;

  if (trigger.kind !== "event") return null;

  const parsedPayload = jsonObjectSchema.safeParse(trigger.payload ?? {});
  const payload = parsedPayload.success ? parsedPayload.data : {};

  const documentIdValue = payload["documentId"];
  const documentId = isNonEmptyString(documentIdValue) ? documentIdValue : undefined;

  const receiptIdValue = payload["receiptId"];
  const receiptId = isNonEmptyString(receiptIdValue) ? receiptIdValue : undefined;

  const reasonValue = payload["reason"];
  const reason = isNonEmptyString(reasonValue) ? reasonValue : undefined;

  if (!documentId && receiptId && trigger.source && isInboundEventSource(trigger.source)) {
    return buildReceiptTriggerMessage({
      userId: input.userId,
      source: trigger.source,
      type: trigger.type,
      rawKind: trigger.rawKind,
      receiptId,
    });
  }

  if (!documentId) {
    return {
      role: "user",
      content: [
        '<trigger_event unavailable="true">',
        xmlTag("source", trigger.source ?? "unknown"),
        xmlTag("type", trigger.type ?? "unknown"),
        xmlTag("reason", reason ?? "unknown"),
        xmlTag("unavailable_reason", "missing_document_id"),
        "</trigger_event>",
      ].join("\n"),
    };
  }

  const rows = await db()
    .select({
      id: documents.id,
      source: documents.source,
      sourceId: documents.sourceId,
      sourceThreadId: documents.sourceThreadId,
      title: documents.title,
      content: documents.content,
      url: documents.url,
      authoredAt: documents.authoredAt,
      metadata: documents.metadata,
    })
    .from(documents)
    .where(and(eq(documents.userId, input.userId), eq(documents.id, documentId)))
    .limit(1);

  const doc = rows[0];

  if (!doc) {
    return {
      role: "user",
      content: [
        '<trigger_event unavailable="true">',
        xmlTag("source", trigger.source ?? "unknown"),
        xmlTag("type", trigger.type ?? "unknown"),
        xmlTag("document_id", documentId),
        xmlTag("reason", reason ?? "unknown"),
        xmlTag("unavailable_reason", "document_not_found"),
        "</trigger_event>",
      ].join("\n"),
    };
  }

  const typed = parseDocumentMetadata(doc);
  const metadataSubset = typed.source === "gmail" ? pickTriggerMetadata(typed.metadata) : {};
  const textSource = triggerTextSource(doc.source);

  return {
    role: "user",
    content: [
      "<trigger_event>",
      xmlTag("source", trigger.source ?? doc.source),
      xmlTag("type", trigger.type ?? "unknown"),
      xmlTag("document_id", doc.id),
      xmlTag("provider_id", doc.sourceId),
      doc.sourceThreadId ? xmlTag("thread_id", doc.sourceThreadId) : "",
      doc.title ? untrustedText({ source: textSource, field: "title" }, doc.title) : "",
      doc.authoredAt ? xmlTag("authored_at", doc.authoredAt.toISOString()) : "",
      doc.url ? untrustedText({ source: "integration", field: "url" }, doc.url) : "",
      reason ? xmlTag("reason", reason) : "",
      untrustedText({ source: textSource, field: "metadata" }, JSON.stringify(metadataSubset)),
      ...triggerEventExcerptTags(textSource, doc.content),
      "</trigger_event>",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

/**
 * The `<trigger_event>` for an inbound receipt (ADR-0097). It reads the receipt's document,
 * not the raw payload, and bounds the body. `documents.raw` never reaches the model.
 */
async function buildReceiptTriggerMessage(input: {
  userId: string;
  source: InboundEventSource;
  type: string | undefined;
  rawKind: string | undefined;
  receiptId: string;
}): Promise<TranscriptMessage> {
  const doc = await readReceiptDocument({
    id: input.receiptId,
    userId: input.userId,
    provider: input.source,
  });

  const identity = [
    xmlTag("source", input.source),
    xmlTag("type", input.type ?? "unknown"),
    // The provider names the raw kind (a header and a payload action), so the prompt gets it as
    // integration text. The routing value stays as it is.
    input.rawKind ? untrustedText({ source: "integration", field: "raw_kind" }, input.rawKind) : "",
    xmlTag("receipt_id", input.receiptId),
  ];

  if (!doc) {
    return {
      role: "user",
      content: [
        '<trigger_event unavailable="true">',
        ...identity,
        xmlTag("unavailable_reason", "receipt_document_not_found"),
        "</trigger_event>",
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }

  const textSource = triggerTextSource(input.source);

  return {
    role: "user",
    content: [
      "<trigger_event>",
      ...identity,
      doc.title ? untrustedText({ source: textSource, field: "title" }, doc.title) : "",
      doc.authoredAt ? xmlTag("authored_at", doc.authoredAt.toISOString()) : "",
      doc.url ? untrustedText({ source: "integration", field: "url" }, doc.url) : "",
      doc.summary ? untrustedText({ source: textSource, field: "summary" }, doc.summary) : "",
      ...triggerEventExcerptTags(textSource, doc.content),
      "</trigger_event>",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

function triggerEventExcerptTags(source: UntrustedSource, content: string): string[] {
  const excerpt = content.slice(0, TRIGGER_EVENT_EXCERPT_CHARS);

  return [
    xmlTag("truncated", String(content.length > excerpt.length)),
    untrustedText({ source, field: "excerpt" }, excerpt),
  ];
}

/** Gmail text is mail; every other trigger source is an integration (docs/theory/untrusted-text.md). */
function triggerTextSource(source: string): UntrustedSource {
  return source === "gmail" ? "mail" : "integration";
}

/** The Gmail trigger keys `<trigger_event>` keeps; others are dropped. `JSON.stringify` omits an absent key. */
function pickTriggerMetadata({
  from,
  to,
  cc,
  labelIds,
  snippet,
  historyId,
  sizeEstimate,
}: GmailDocumentMetadata) {
  return { from, to, cc, labelIds, snippet, historyId, sizeEstimate };
}

/** A value that code wrote: a source, a type, an ID, a time. Outside text goes in `untrustedText`. */
function xmlTag(name: string, value: string): string {
  return `<${name}>${escapeMarkupText(value)}</${name}>`;
}
