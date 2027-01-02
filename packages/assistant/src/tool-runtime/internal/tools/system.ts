import {
  appendArtifactInput,
  activateWorkflowInput,
  ASK_USER_LIMITS,
  askUserInput,
  askUserModelInput,
  authorWorkflowInput,
  CODE_RUN_TOOL,
  createArtifactInput,
  editInstructionInput,
  forgetInstructionInput,
  listInstructionsInput,
  listTodosInput,
  loadToolInput,
  currentTimeInput,
  promoteScratchInput,
  readScratchInput,
  readUserContextInput,
  recoverWorkflowInput,
  fetchUrlInput,
  rememberInput,
  searchToolsInput,
  resolveTodoInput,
  suggestTodoInput,
  updateArtifactInput,
  webSearchInput,
  writeScratchInput,
  spawnSubAgentInput,
} from "@alfred/contracts";
import type { AskUserResult, IanaTimezone, ScratchEntry } from "@alfred/contracts";
import {
  appendArtifactPage,
  appendArtifactSection,
  createArtifact,
  updateArtifact,
  type ArtifactWriteContext,
} from "@alfred/assistant/artifacts";
import type {
  ListInstructionsResult,
  ListTodosResult,
  LiveChatToolExecuteContext,
  ReadUserContextResult,
  ReadResult,
  SystemToolScratchpad,
  ToolExecuteContext,
  WebSearchToolResult,
} from "@alfred/assistant/tool-runtime";
import {
  activateWorkflow,
  authorWorkflow,
  callerLabel,
  editInstruction,
  forgetInstruction,
  instructionWordsAreTheUsers,
  listInstructions,
  listTodos,
  readUserContext,
  recoverWorkflow,
  rememberStandingInstruction,
  checkInstruction,
  resolveTodo,
  scratchpad,
  spawnSubAgent,
  startToolLoadSpan,
  startToolSearchSpan,
  suggestTodo,
  webSearch,
} from "@alfred/assistant/tool-runtime";
import { inZone } from "@alfred/assistant/time";
import { logger } from "@alfred/logging";
import { redactCredentialUrl, runFetchUrl, type FetchUrlResult } from "./fetch-url";
import { urlAppearsInPriorContext } from "@alfred/assistant/tool-runtime/url-provenance";
import { claimRunFetch } from "@alfred/assistant/tool-runtime/fetch-budget";
import {
  fetchUrlEvidence,
  listInstructionsEvidence,
  listTodosEvidence,
  readScratchEvidence,
  webSearchEvidence,
} from "./system-read-evidence";
import { historyTools } from "./history";
import { thingTools } from "./things";
import {
  liveTool,
  outwardToolsForSubAgent,
  NO_TOOL_EFFECTS,
  type RegisteredTool,
} from "@alfred/assistant/tool-runtime";
import {
  resolveExactToolLoad,
  searchAvailableTools,
} from "@alfred/assistant/tool-runtime/discovery";

/**
 * The context of an instruction write: the chat thread, the staging row, and the model, so the
 * adapter can cite the user's words or the user's approval, and the producer (ADR-0123).
 */
function instructionCallContext(ctx: ToolExecuteContext) {
  return {
    userId: ctx.userId,
    runId: ctx.runId,
    stepId: ctx.stepId,
    toolCallId: ctx.toolCallId,
    threadId: ctx.chat?.threadId,
    stagingId: ctx.stagingId,
    modelId: ctx.modelId,
  };
}

/**
 * Why an instruction write may run with no card: code found its words in the user's own turn of
 * this thread, so a mail or a page that the agent read cannot supply them (ADR-0115, ADR-0130
 * decision 2 as amended 2026-11-23). Any other call keeps the `high` card.
 */
const INSTRUCTION_WORDS_DOWNGRADE =
  "The words that readers read are the user's own words in a user turn of this thread.";

/** The scratchpad this call reaches: the parent's for a sub-agent, written as the caller. */
function callerScratchpad(ctx: ToolExecuteContext): SystemToolScratchpad {
  return scratchpad({ runId: ctx.scratchpadRunId, writer: ctx.caller });
}

/** Artifact provenance from the chat turn. The message row does not exist yet, so the turn links it on finalize. */
function artifactWriteContext(ctx: LiveChatToolExecuteContext): ArtifactWriteContext {
  return { userId: ctx.userId, threadId: ctx.chat.threadId, runId: ctx.runId };
}

/** The instant plus the user's wall clock, for `alfred.run.now`. */
export function currentTimeSnapshot(timezone: IanaTimezone, now: Date = new Date()) {
  return {
    isoTime: now.toISOString(),
    ...inZone(timezone).clock(now),
    timezone,
  };
}

/** The refusal of a URL that no source of the run holds (ADR-0130 decision 3). */
const FETCH_URL_NOT_IN_PRIOR_CONTEXT =
  "This URL is not in the user's messages or in an earlier tool result, so Alfred did not fetch it. Fetch a URL exactly as a source gives it, or ask the user to paste the URL.";

/** `alfred.run.scratch.read` result. Named so the Code Mode index reads its type (ADR-0124). */
export type ReadScratchResult =
  | { ok: true; key: string; found: false }
  | { ok: true; key: string; found: true; entry: ScratchEntry<unknown> };

export const systemTools: readonly RegisteredTool[] = [
  ...historyTools,
  ...thingTools,
  liveTool({
    integration: "system",
    name: "system.search_tools",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    availability: { surface: "kernel" },
    description:
      "Search registered tools and connected MCP catalogs by capability. The result field loaded names the registered hit that is already loaded: call it directly on your next turn. Connected catalog hits instead return name mcp.call with a ref (connectionId, remoteName); load mcp.call with system.load_tool and pass that ref's fields to invoke the remote tool. A hit named system.code_run is a read that runs inside a script: call its hostFunction there (mcp.read(ref, args) for a connected read). A runnable hit gives `route` (`script`: call it in the script; `direct`: call it directly, with `directReason`; `unavailable`: this run cannot call the tool) and `approval` (card: the call shows the user an approval card). A classified read also gives `class`: `secret` (it can return a key or a token) or `ordinary`.",
    discovery: {
      title: "Search tools",
      summary:
        "Find an available capability and its exact tool name without exposing full schemas.",
      aliases: ["find a tool", "discover tools", "tool catalog"],
      tags: ["tools", "capabilities", "discovery"],
      entities: ["tool", "capability"],
      verbs: ["search", "find", "discover"],
    },
    inputSchema: searchToolsInput,
    execute: async (input, ctx) => {
      const span = startToolSearchSpan({
        runId: ctx.runId,
        caller: callerLabel(ctx.caller),
        queryChars: input.query.length,
        startedAt: new Date(),
      });

      const startMs = Date.now();

      try {
        const candidates = await searchAvailableTools({
          userId: ctx.userId,
          query: input.query,
          limit: input.limit,
          allowedIntegrations: ctx.allowedIntegrations ?? [],
          context: ctx.runContext,
          approvalThreadId: ctx.approvalThreadId,
        });

        span.end({
          candidateNames: candidates.map((candidate) => candidate.name),
          latencyMs: Date.now() - startMs,
        });

        // Echo the query: a reloaded tool card has no `argsPreview` to show it.
        return { ok: true, query: input.query, candidates };
      } catch (error) {
        span.error();
        throw error;
      }
    },
    // The round folds the best hit the run may call. Test `name`, not `ref`: the curated
    // `mcp.call` entry has no ref. A script read hit names `system.code_run`, which a `code_run`
    // run always has. Search also ranks unavailable matches, so skip them.
    // An empty fold stores NULL, the same as a row from before the effects column.
    effects: (output) => {
      const names = output.candidates.flatMap((candidate) =>
        candidate.availability === "available" &&
        candidate.name !== "mcp.call" &&
        candidate.name !== CODE_RUN_TOOL
          ? [candidate.name]
          : [],
      );

      return names.length === 0 ? NO_TOOL_EFFECTS : { activation: { kind: "search_fold", names } };
    },
  }),
  liveTool({
    integration: "system",
    name: "system.load_tool",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    availability: { surface: "kernel" },
    description:
      "Load one exact available tool by the qualified name returned from system.search_tools. Prefer search_tools, which already loads its best registered hit; use this for a different name, including mcp.call for a connected-catalog ref. Its schema is available on the next model turn.",
    discovery: {
      title: "Load tool",
      summary: "Add one exact available tool to the run-local active surface for the next turn.",
      aliases: ["activate tool", "enable tool"],
      tags: ["tools", "capabilities", "discovery"],
      entities: ["tool", "capability"],
      verbs: ["load", "activate", "enable"],
      relatedTools: ["system.search_tools"],
    },
    inputSchema: loadToolInput,
    execute: async (input, ctx) => {
      const span = startToolLoadSpan({
        runId: ctx.runId,
        caller: callerLabel(ctx.caller),
        toolName: input.name,
        source: "model_load",
        startedAt: new Date(),
      });

      const startMs = Date.now();

      try {
        const result = await resolveExactToolLoad({
          userId: ctx.userId,
          name: input.name,
          allowedIntegrations: ctx.allowedIntegrations ?? [],
          context: ctx.runContext,
        });

        // A bare `{ ok: true }` here reads as "now loaded", so the model loads the same tool again.
        const alreadyActive = result.ok && ctx.activeTools.includes(result.name);

        span.end({
          outcome: alreadyActive ? "already_active" : result.ok ? "ok" : result.status,
          latencyMs: Date.now() - startMs,
        });

        if (alreadyActive) {
          return {
            ...result,
            alreadyActive: true,
            message: `${result.name} was already loaded, so this load changed nothing. Call ${result.name} directly; do not load it again.`,
          };
        }

        return result;
      } catch (error) {
        span.error();
        throw error;
      }
    },
    effects: (output) =>
      output.ok ? { activation: { kind: "load", name: output.name } } : NO_TOOL_EFFECTS,
  }),
  liveTool({
    integration: "system",
    name: "alfred.run.now",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    // In the kernel: a chat message carries no time, so the model looks it up (ADR-0130 amendment (f)).
    availability: { surface: "kernel" },
    description:
      "Return the current instant and the user's local date, time, weekday, timezone, and UTC offset.",
    discovery: {
      title: "Current time",
      summary: "Read the current time in the user's operational timezone.",
      aliases: ["what time is it", "today's date", "current date"],
      tags: ["time", "date", "temporal grounding"],
      entities: ["time", "date", "timezone"],
      verbs: ["read", "check"],
    },
    inputSchema: currentTimeInput,
    execute: async (_input, ctx) => currentTimeSnapshot(ctx.timezone),
  }),
  liveTool({
    integration: "system",
    name: "alfred.workflows.draft",
    riskTier: "no_risk",
    replay: "unsafe",
    lifetime: "thread",
    availability: { requiresLiveChat: true, callers: ["boss"] },
    description:
      "Save an inactive workflow draft and return its server-canonical activation input.",
    discovery: {
      title: "Author workflow",
      summary: "Save an editable workflow draft from a user's chat request.",
      aliases: ["create automation", "save recurring workflow", "draft workflow"],
      tags: ["workflow", "automation", "schedule"],
      entities: ["workflow", "automation"],
      verbs: ["author", "draft", "save"],
      relatedTools: ["alfred.workflows.activate"],
    },
    inputSchema: authorWorkflowInput,
    execute: async (input, ctx) =>
      authorWorkflow({
        userId: ctx.userId,
        runId: ctx.runId,
        timezone: ctx.timezone,
        input,
      }),
  }),
  liveTool({
    integration: "system",
    name: "alfred.workflows.recheck",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    availability: { requiresLiveChat: true, callers: ["boss"] },
    description:
      "Revalidate one exact immutable workflow draft after setup and return the server-canonical activation proposal. Copy that proposal directly into alfred.workflows.activate; never reconstruct it.",
    discovery: {
      title: "Recover workflow",
      summary: "Resume a blocked workflow draft after connection or permission setup.",
      aliases: ["resume workflow recovery", "continue workflow activation"],
      tags: ["workflow", "recovery", "activation"],
      entities: ["workflow", "draft", "automation"],
      verbs: ["recover", "resume", "continue"],
      relatedTools: ["alfred.workflows.activate"],
    },
    inputSchema: recoverWorkflowInput,
    execute: async (input, ctx) =>
      recoverWorkflow({
        userId: ctx.userId,
        workflowId: input.workflowId,
        revisionId: input.revisionId,
      }),
  }),
  liveTool({
    integration: "system",
    name: "alfred.workflows.activate",
    riskTier: "high",
    replay: "unsafe",
    // ADR-0136 decision 3: the workflow runs after the thread ends, so Full Autonomy keeps the card.
    lifetime: "lasting",
    availability: { requiresLiveChat: true, callers: ["boss"] },
    description: "Publish the exact workflow definition in this editable approval contract.",
    discovery: {
      title: "Activate workflow",
      summary: "Publish an approved workflow revision and start its future occurrences.",
      aliases: ["approve automation", "publish workflow", "enable recurring workflow"],
      tags: ["workflow", "automation", "approval"],
      entities: ["workflow", "automation"],
      verbs: ["activate", "publish", "approve"],
      relatedTools: ["alfred.workflows.draft"],
    },
    inputSchema: activateWorkflowInput,
    execute: async (input, ctx) =>
      activateWorkflow({
        userId: ctx.userId,
        input,
        createdByRunId: ctx.runId,
      }),
  }),
  liveTool({
    integration: "system",
    name: "alfred.run.agents.spawn",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    description:
      "Spawn one focused sub-agent run with an isolated brief. Reserve it for a subtask that needs its own multi-step investigation across several sources (memory + the user's accounts + the web, or a long open-ended research question). It costs a second model run, and its tool calls are no more parallel than yours. Do NOT spawn one for a bounded lookup chain you can run directly — one search plus a batch or a few fetches from a single integration (a daily GitHub summary, today's calendar, one person's recent mail) is a direct call, not a delegation. " +
      "You can keep working after the spawn. Before your final answer, Alfred waits for each sub-agent you spawned and gives you its result as a note; then you answer with it.",
    // Lazy (ADR-0130 decision 6): prod used it rarely, and the runtime joins the child, so the
    // model needs no await tool.
    availability: { callers: ["boss"] },
    inputSchema: spawnSubAgentInput,
    execute: async (input, ctx) => {
      const workflowAllowed = ctx.allowedIntegrations ?? [];
      const requestedAllowed = input.allowedIntegrations;

      if (
        workflowAllowed.length > 0 &&
        requestedAllowed.some((slug) => !workflowAllowed.includes(slug))
      ) {
        return {
          ok: false,
          status: "not_allowed",
          reason: "workflow_allowed_integrations_cap",
          allowedIntegrations: workflowAllowed,
        };
      }

      return await spawnSubAgent({
        parentRunId: ctx.runId,
        parentToolCallId: ctx.toolCallId,
        userId: ctx.userId,
        subId: input.subId,
        brief: input.brief,
        allowedIntegrations: requestedAllowed.length > 0 ? requestedAllowed : [...workflowAllowed],
        outwardTools: ctx.allowedTools ? outwardToolsForSubAgent(ctx.allowedTools) : undefined,
        // Only a chat parent has one. The child streams its trail into that turn.
        chat: ctx.chat,
      });
    },
  }),
  liveTool({
    integration: "system",
    name: "alfred.run.ask",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    description:
      `Ask the user ${ASK_USER_LIMITS.questions.min} to ${ASK_USER_LIMITS.questions.max} questions and wait for the answers before you continue. ` +
      "Ask only when the request is ambiguous and a wrong guess would waste work; never ask for something you can look up. " +
      "Never ask whether to make a call that the connected-integrations list marks as waiting for approval; its approval card already asks. " +
      "If your reply would end by asking the user to choose or to supply something you need to finish, call this instead. " +
      "This includes an open answer, such as names or a list: offer the likeliest choices as options, and the free-text answer takes the rest. " +
      "Ask every question in one call, because each call pauses the turn. " +
      `Give each question ${ASK_USER_LIMITS.options.min} to ${ASK_USER_LIMITS.options.max} options. Put the option you recommend first and end its label with "(Recommended)". ` +
      "Never add an option that only invites free text, such as 'Other' or 'Name them'; the card always adds a free-text answer. " +
      "Never put a question for the user in a sub-agent brief; ask here first. Never fill `answers` yourself.",
    // A question needs a person on a live thread. Kernel: the prompt sends every ambiguous request here.
    availability: { surface: "kernel", requiresLiveChat: true, callers: ["boss"] },
    // ADR-0099: `execute` runs only on resume. An approval with no edit has no answers.
    staging: "question",
    // The runtime schema accepts `answers`; the model schema hides it, or the model fills it.
    inputSchema: askUserInput,
    modelInputSchema: askUserModelInput,
    execute: async (input): Promise<AskUserResult> => {
      if (input.answers === undefined) {
        return {
          status: "unanswered",
          reason: "no_answers",
          questions: input.questions,
          message:
            "The user resumed the turn without answering. Continue on a reasonable assumption and state it in one sentence.",
        };
      }

      return { status: "answered", questions: input.questions, answers: input.answers };
    },
  }),
  liveTool({
    integration: "system",
    name: "system.read_user_context",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    description:
      "Read Alfred's bounded user context: profile, facts (confirmed first; an unconfirmed fact carries a label and is weak evidence), preferences, mail history by address, and recent memory. Use for questions about people, standing instructions, preferences, or personal context.",
    // Kernel: it has no intent-bearing discovery metadata, so it would never preload.
    availability: { surface: "kernel" },
    inputSchema: readUserContextInput,
    // The adapter states one reference for each delivered row beside the context.
    readEvidence: "returned_by_execute",
    execute: async (input, ctx): Promise<ReadResult<ReadUserContextResult>> => {
      return await readUserContext({
        input,
        context: {
          userId: ctx.userId,
          runId: ctx.runId,
          stepId: ctx.stepId,
          toolCallId: ctx.toolCallId,
        },
      });
    },
  }),
  liveTool({
    integration: "system",
    name: "alfred.run.scratch.read",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    description:
      "Read a value from the run scratchpad using shared.<path> or scratch.<subId>.<path>.",
    staging: "fast_path",
    inputSchema: readScratchInput,
    refuseInput: (input, ctx) => callerScratchpad(ctx).refusal({ verb: "read", key: input.key }),
    execute: async (input, ctx): Promise<ReadScratchResult> => {
      const entry = await callerScratchpad(ctx).read(input.key);

      if (!entry) return { ok: true, key: input.key, found: false };

      return { ok: true, key: input.key, found: true, entry };
    },
    readEvidence: readScratchEvidence,
  }),
  liveTool({
    integration: "system",
    name: "alfred.run.scratch.write",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    description:
      "Write a value to the run scratchpad using shared.<path> or scratch.<subId>.<path>.",
    staging: "fast_path",
    inputSchema: writeScratchInput,
    refuseInput: (input, ctx) => callerScratchpad(ctx).refusal({ verb: "write", key: input.key }),
    execute: async (input, ctx) => {
      const { writtenBy } = await callerScratchpad(ctx).write(input.key, input.value);

      return { ok: true, key: input.key, writtenBy };
    },
  }),
  liveTool({
    integration: "system",
    name: "alfred.run.scratch.promote",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    description: "Copy a sub-agent scratch value into the boss-owned shared scratchpad.",
    availability: { callers: ["boss"] },
    staging: "fast_path",
    inputSchema: promoteScratchInput,
    refuseInput: (input, ctx) =>
      callerScratchpad(ctx).refusal({
        verb: "promote",
        fromKey: input.fromKey,
        toKey: input.toKey,
      }),
    execute: async (input, ctx) => {
      const entry = await callerScratchpad(ctx).promote(input.fromKey, input.toKey);

      if (!entry) return { ok: true, promoted: false, fromKey: input.fromKey, toKey: input.toKey };

      return { ok: true, promoted: true, fromKey: input.fromKey, toKey: input.toKey, entry };
    },
  }),
  liveTool({
    integration: "system",
    name: "alfred.instructions.save",
    // ADR-0130 decision 2, amended 2026-11-23: no card only when code finds `phrasing` in the
    // user's own turn of this thread and the words name each sender. Else the card asks.
    riskTier: "high",
    resolveRiskTier: async (input, ctx) =>
      (await instructionWordsAreTheUsers({
        userId: ctx.userId,
        threadId: ctx.chat?.threadId,
        words: input.phrasing,
        names: [...(input.targets ?? []), ...(input.senderFilter ?? [])],
      }))
        ? "no_risk"
        : "high",
    riskTierDowngradeReason: INSTRUCTION_WORDS_DOWNGRADE,
    replay: "unsafe",
    // ADR-0136 decision 3: triage reads the instruction after the thread, so Full Autonomy keeps
    // the card. The owner's own words still store it with no card.
    lifetime: "lasting",
    availability: { requiresLiveChat: true },
    description:
      "Store a standing instruction the user stated in chat (ADR-0113). When `phrasing` is the " +
      "user's exact words from a message in this chat, and those words name each sender in " +
      "`targets` and `senderFilter`, it is stored at once with no card, so do not ask again in " +
      "text. Otherwise the user approves it on a card. In the reply, state what was stored, so " +
      "the user can remove a wrong one. Put the user's words, verbatim, in " +
      "`phrasing`. When the words name a class of mail ('investment mail', 'Dependabot " +
      "alerts'), put that class in `scope`: triage matches it by meaning, so a new sender is " +
      "covered. Put a sender in `targets` only when the words name that sender; never expand " +
      "a class into senders from past mail. Choose only the `effects` the words ask for. Call " +
      "alfred.instructions.list first: to change an instruction, pass its `instructionId` and its " +
      "`revision` as `expectedRevision`; for an exception to a broader one, pass `exceptionOf`. " +
      "An active instruction on the same, a wider, a narrower, or an overlapping sender is a " +
      "conflict: ask the user to replace it (`replaces`), " +
      "make the new one an exception to it (`exceptionOf`), or keep both (`coexistsWith`). " +
      "With no choice, the call stores nothing and returns `conflict`. Emails still arrive " +
      "in Gmail.",
    inputSchema: rememberInput,
    // Refuse before the staging row, so a refused input leaves no row. The write decides again
    // under its lock. A failed check leaves that decision to the write.
    refuseProposal: async (input, ctx) => {
      const refusal = await checkInstruction({
        input,
        context: instructionCallContext(ctx),
      }).catch((err: unknown) => {
        logger.warn({ err }, "[remember-instruction] proposal check failed");

        return null;
      });

      return refusal === null ? null : { kind: "text", message: JSON.stringify(refusal) };
    },
    execute: async (input, ctx) => {
      return await rememberStandingInstruction({
        input,
        context: instructionCallContext(ctx),
      });
    },
  }),
  liveTool({
    integration: "system",
    name: "alfred.instructions.list",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    description:
      "List the user's active standing instructions (each with its `factId`, `instructionId`, " +
      "`schemaVersion`, scope, targets, effects, and directive). Call this before forgetting, " +
      "editing, or revising one so you target the right id, and " +
      "to check whether a new request duplicates or conflicts with an existing instruction. " +
      "Triage and the briefing read an instruction as its words (`phrasing`, else `directive`). " +
      "Rows with the same words are one instruction to them: `sameWordsCount` is the number of " +
      "such rows. The result " +
      "is capped; if `truncated` is true and the target is unclear, ask the user to narrow it.",
    inputSchema: listInstructionsInput,
    execute: async (input, ctx): Promise<ListInstructionsResult> => {
      return await listInstructions({
        input,
        context: {
          userId: ctx.userId,
          runId: ctx.runId,
          stepId: ctx.stepId,
          toolCallId: ctx.toolCallId,
        },
      });
    },
    readEvidence: listInstructionsEvidence,
  }),
  liveTool({
    integration: "system",
    name: "alfred.instructions.retire",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    description:
      "Remove a standing instruction the user explicitly asked you to drop, by its `factId` (from " +
      "alfred.instructions.list). Non-destructive — the instruction is retired, not erased. It also " +
      "retires every active row with the same words, because triage and the briefing read those " +
      "rows as one instruction; `retiredFactIds` lists each retired row. Tell the user how many " +
      "rows were retired when it is more than one. If you're not " +
      "sure which instruction the user means, list them and ask rather than guessing.",
    inputSchema: forgetInstructionInput,
    execute: async (input, ctx) => {
      return await forgetInstruction({
        input,
        context: {
          userId: ctx.userId,
          runId: ctx.runId,
          stepId: ctx.stepId,
          toolCallId: ctx.toolCallId,
        },
      });
    },
  }),
  liveTool({
    integration: "system",
    name: "alfred.instructions.edit",
    // As `alfred.instructions.save`: no card only when code finds the new words in the user's own turn.
    riskTier: "high",
    resolveRiskTier: async (input, ctx) =>
      (await instructionWordsAreTheUsers({
        userId: ctx.userId,
        threadId: ctx.chat?.threadId,
        words: input.directive,
        names: [],
      }))
        ? "no_risk"
        : "high",
    riskTierDowngradeReason: INSTRUCTION_WORDS_DOWNGRADE,
    replay: "safe",
    // As `alfred.instructions.save`: the new words act after the thread.
    lifetime: "lasting",
    description:
      "Change a schemaVersion 1 standing instruction's words or display label, by its `factId` " +
      "(from alfred.instructions.list), without changing what it targets. When `directive` is the " +
      "user's exact words from a message in this chat, it changes at once; otherwise the user " +
      "approves it on a card. Revise a schemaVersion 2 " +
      "instruction with alfred.instructions.save and its `instructionId` instead. To point an instruction at a different " +
      "sender, forget the wrong one and remember the right one instead. New words replace the " +
      "words that triage and the briefing read, on every schemaVersion 1 row with the same words " +
      "(`editedCount` rows). A schemaVersion 2 row with the same words is not changed and is " +
      "listed under `sameWordsNotEdited`: its old words stay in force until you revise it with " +
      "alfred.instructions.save. A row that targets a DOMAIN carries no display label and returns the " +
      "ignored label under `droppedInputs`. Tell the user what changed and what did not.",
    inputSchema: editInstructionInput,
    execute: async (input, ctx) => {
      return await editInstruction({
        input,
        context: instructionCallContext(ctx),
      });
    },
  }),
  liveTool({
    integration: "system",
    name: "alfred.todos.list",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    description:
      "List the user's todos (each with its `id`, `name`, `status`, `dueDate`, `sources`, and " +
      "`creatorActor`). Never changes a todo. By default it returns the live todos in the rail " +
      "(`suggested` and `open`); pass `status` for one other status. Call it when the user " +
      "asks what is on their list, or to get the ids for alfred.todos.dismiss with kind `todo_ids`. " +
      "`creatorActor` is null when the creation was not recorded. The result is capped; if " +
      "`truncated` is true, say that the list is partial.",
    inputSchema: listTodosInput,
    execute: async (input, ctx): Promise<ListTodosResult> => {
      return await listTodos({
        input,
        context: {
          userId: ctx.userId,
          runId: ctx.runId,
          stepId: ctx.stepId,
          toolCallId: ctx.toolCallId,
        },
      });
    },
    readEvidence: listTodosEvidence,
  }),
  liveTool({
    integration: "system",
    name: "alfred.todos.dismiss",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    description:
      "Dismiss live todos, only when the user asks you to dismiss or clear them. A saved " +
      "standing instruction is not such a request: do not call this after alfred.instructions.save " +
      "unless the user also asked to clear the todos. Kind `gmail_sender` dismisses the todos " +
      "from the Gmail threads of a resolved sender or a thread: use it when the user names a " +
      "sender or an email. " +
      "Kind `todo_ids` dismisses the exact todos in `todoIds`: use it when you chose the todos " +
      "by id, for example from alfred.todos.list. An id that is not a live todo of the user is not " +
      "changed and is returned under `skipped` with its reason.",
    inputSchema: resolveTodoInput,
    execute: async (input, ctx) => {
      return await resolveTodo({
        input,
        context: {
          userId: ctx.userId,
          runId: ctx.runId,
          stepId: ctx.stepId,
          toolCallId: ctx.toolCallId,
        },
      });
    },
  }),
  liveTool({
    integration: "system",
    name: "alfred.todos.suggest",
    // A suggestion has no outside effect (ADR-0050). The todo row is the audit.
    riskTier: "no_risk",
    replay: "unsafe",
    lifetime: "thread",
    description:
      "Propose a todo for the user's quick rail. Inserts a 'suggested' row the user can accept or dismiss — it never acts on the user's behalf. Idempotent: if a live todo already references one of the given sources, the refs merge into it instead of duplicating. A Gmail thread the user has already answered is suppressed (status 'suppressed', reason 'user_already_replied') — the loop is closed, so do not ask the user to reply again.",
    inputSchema: suggestTodoInput,
    execute: async (input, ctx) => {
      return await suggestTodo({
        input,
        context: {
          userId: ctx.userId,
          runId: ctx.runId,
          stepId: ctx.stepId,
          toolCallId: ctx.toolCallId,
        },
      });
    },
  }),
  liveTool({
    integration: "system",
    name: "integrations.web.search",
    // Cost is logged under api_call_log.kind = 'web_search'.
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    // Its result is text from outside Alfred, so a URL in it is an integrations.web.fetch source (ADR-0130).
    outsideText: true,
    // Kernel: a hot path for person and company research.
    availability: { surface: "kernel" },
    description:
      "Search the live web and get back what the search found: a synthesized answer, source results/citations behind it (open a result URL with integrations.web.fetch to read the page in full), and the queries actually run. Use this for current events, facts you're unsure of, or public background on a person or company — don't guess from memory when a lookup would settle it. It surfaces candidate matches even when uncertain rather than stopping at 'no confident match', so treat a thin result as a cue to search a different angle or drill a source, not a dead end. The query leaves Alfred for a search engine, so it names only the subject of the search (a public person, company, product, event, or URL), never the reason for the search or the user's private context. A query that holds an email address, a phone number, or a secret (a key, a card number, a bank account number) is refused with a fix hint.",
    inputSchema: webSearchInput,
    execute: async (input, ctx): Promise<WebSearchToolResult> => {
      return await webSearch({
        input,
        context: {
          userId: ctx.userId,
          runId: ctx.runId,
          stepId: ctx.stepId,
          toolCallId: ctx.toolCallId,
        },
      });
    },
    readEvidence: webSearchEvidence,
  }),
  liveTool({
    integration: "system",
    name: "integrations.web.fetch",
    // ADR-0071: text only, size-bounded, binary reported, host-guarded for SSRF.
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    // Its result is text from outside Alfred, so a URL in it is an integrations.web.fetch source (ADR-0130).
    outsideText: true,
    description:
      "Read the contents of a known http(s) URL in as sanitized text. Use this when you already hold a link (from the user, read_user_context, or a prior tool result) and need what the page actually says — 'read my website', 'summarize this page', 'what does this link say'. This reads a page you can name; use integrations.web.search to discover sources for a question instead. Reads JavaScript-rendered pages too (X/Twitter profiles and tweets, and other single-page apps): when the plain read comes back empty it re-fetches through a headless renderer, so prefer it over integrations.web.search for 'what's in his bio', 'read his recent tweets' — integrations.web.search only sees lagged second-hand commentary about X. Returns readable text (HTML stripped), the page title, and the final URL; binary resources (PDFs, images) are reported honestly, not downloaded. It fetches only a URL that appears in the user's messages or in an earlier tool result; a URL you build or change is refused.",
    inputSchema: fetchUrlInput,
    // ADR-0130 decision 3: only a URL from the user or from an earlier tool result. Before the
    // staging row, so a refused URL is never fetched and never saved. A replay does not ask again.
    refuseProposal: async (input, ctx) =>
      (await urlAppearsInPriorContext(
        {
          userId: ctx.userId,
          runId: ctx.runId,
          scratchpadRunId: ctx.scratchpadRunId,
          approvalThreadId: ctx.approvalThreadId,
        },
        input.url,
      ))
        ? null
        : { kind: "text", message: FETCH_URL_NOT_IN_PRIOR_CONTEXT },
    execute: async (input, ctx): Promise<FetchUrlResult> => {
      // Dispatch always stages this tool. With no row, the run cannot count the fetch.
      if (ctx.stagingId === undefined) {
        throw new Error("[tools] integrations.web.fetch ran without a staging row");
      }

      // One budget for the run (harness.md decision 28): a cap, and no repeat. Direct calls and
      // the nested reads of a script dispatch this tool, so both meet the same check.
      const budget = await claimRunFetch({
        userId: ctx.userId,
        runId: ctx.runId,
        parentRunId: ctx.scratchpadRunId,
        chatThreadId: ctx.approvalThreadId,
        stagingId: ctx.stagingId,
        url: input.url,
      });

      if (!budget.ok) {
        return {
          ok: false,
          url: input.url,
          reason: budget.reason,
          message: budget.message,
        };
      }

      // The caller's signal cancels the read with its run (#286); without one, the fetch keeps
      // its own deadline.
      return await runFetchUrl({
        url: input.url,
        ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
      });
    },
    // Scrub credential values from the URL before it reaches a trace or a staging row.
    redactInput: (input) => ({ ...input, url: redactCredentialUrl(input.url) }),
    readEvidence: fetchUrlEvidence,
  }),
  liveTool({
    integration: "system",
    name: "alfred.artifacts.create",
    executionLane: "artifact_mutation",
    artifactStream: "replace",
    riskTier: "no_risk",
    replay: "unsafe",
    lifetime: "thread",
    description:
      "Produce a rich artifact the user reads in a side panel: a written `document` (markdown) or a deck/PDF of `pages` (HTML). Use this when the user asks you to write, draft, or build something substantial, instead of dumping it all into the chat reply. Pick the medium by how the deliverable is meant to be consumed, not by which looks more impressive: if it is read as prose — a brief, an overview, a primer, a report, notes, an explainer, a write-up — author a `document`. Reserve `pages` for deliverables that are inherently presentational or visually laid out — a slide deck or presentation to show, a pitch, a designed one-pager, a résumé, a printable PDF. When the ask is ambiguous, default to `document`: it is the right home for reading material and far cheaper to produce, so only reach for `pages` when the user actually signals slides, a deck, a presentation, or a designed/printable page. Opens the artifact; for a `document` author the opening section here (≤~1,800 words) and continue with alfred.artifacts.append and a `section` — do not attempt the whole document in one call; for `pages` follow with alfred.artifacts.append and a `page` per page. Each page is body-level HTML authored against the Alfred house shell: write only the page body, not a full standalone document. This is in-app content, not a downloadable file.",
    availability: { requiresLiveChat: true },
    inputSchema: createArtifactInput,
    execute: async (input, ctx) => await createArtifact(artifactWriteContext(ctx), input),
    effects: (output) => ({ artifactId: output.artifactId }),
  }),
  liveTool({
    integration: "system",
    name: "alfred.artifacts.append",
    executionLane: "artifact_mutation",
    // Only a `section` streams: a page already shows one page at a time.
    artifactStream: "append",
    riskTier: "no_risk",
    replay: "unsafe",
    lifetime: "thread",
    description:
      "Add to an artifact created with alfred.artifacts.create. Send exactly one of `section` or `page`. " +
      "For a `document`, send `section`: one section of markdown. Call once per section, in order — do not attempt the whole document in one call; each section renders in the sidebar as you add it. Write your own `##` headings and keep each section self-contained (close every code fence, finish every list/table) since the sidebar re-renders the accumulated document as each section arrives. Also use this to extend a document from an earlier turn. " +
      "For a `pages` artifact, send `page`: one page. Call once per page, in order. Write body-level HTML only: never emit <html>, <head>, <body>, <!doctype>, <script>, external <link>/CDN tags, page width/height, page margins, or a body background. The Alfred house shell supplies page geometry, white surface, typography, tokens, and classes at render time. Preferred classes: art-stack, art-row, art-grid-2, art-split, art-center, art-between, art-fill, art-grow, art-wrap; art-display, art-title, art-headline, art-subhead, art-body, art-caption, art-eyebrow; art-card, art-panel, art-badge, art-rule, art-accent-mark, art-dot, art-list, art-stat-value, art-stat-label, art-bar-track, art-bar-fill. For a `pdf` document (resume, report, one-pager) use the denser document vocabulary instead of the big slide type: the first content wrapper must be art-doc, then compose with art-doc-name, art-doc-role, art-doc-section, art-doc-heading, art-doc-body, art-doc-meta, art-doc-header, art-doc-contact, art-doc-lede, art-doc-entry, art-doc-cols, art-doc-chips, and art-doc-rule. PDF pages that override --art-* tokens or declare custom font, font-family, or font-size values are rejected. Keep everything inside the fixed page box; there is no scrolling. Use one idea per page, split crowded content, keep code blocks short, and use a small inline <style> only for one-off geometry (reference the design tokens, never hardcode colors). Pages appear in the sidebar as you add them.",
    availability: { requiresLiveChat: true },
    inputSchema: appendArtifactInput,
    execute: async (input, ctx) => {
      const write = artifactWriteContext(ctx);

      // The parse gives a section or a page, so an input without a page has a section.
      if (input.page !== undefined) {
        return await appendArtifactPage(write, { artifactId: input.artifactId, ...input.page });
      }

      return await appendArtifactSection(write, {
        artifactId: input.artifactId,
        markdown: input.section,
      });
    },
    effects: (output) => (output.ok ? { artifactId: output.artifactId } : NO_TOOL_EFFECTS),
  }),
  liveTool({
    integration: "system",
    name: "alfred.artifacts.update",
    executionLane: "artifact_mutation",
    artifactStream: "replace",
    riskTier: "no_risk",
    replay: "unsafe",
    lifetime: "thread",
    description:
      "Revise an existing artifact: rename it, make targeted text edits, replace a document's markdown, or replace a deck's full page list. Use this when the user asks to change content you already produced this conversation. To add a section or page at the end, use alfred.artifacts.append instead. For a targeted change, send `edits`: exact oldString/newString pairs that save together, so you resend only what changes. Replace the full markdown or pages only for a broad rewrite. For cross-turn content replacement, work only from a reference with contentComplete=true and copy its baseContentHash; never replace content from a partial reference. Rename-only edits and `edits` need no hash.",
    availability: { requiresLiveChat: true },
    inputSchema: updateArtifactInput,
    execute: async (input, ctx) => await updateArtifact(artifactWriteContext(ctx), input),
    effects: (output) => (output.ok ? { artifactId: output.artifactId } : NO_TOOL_EFFECTS),
  }),
];
