import { recordFindInput, recordGetInput, type RecordSource } from "@alfred/contracts";
import type {
  ChatHistoryFetchResult,
  ChatHistorySearchResult,
  ContextSearchToolResult,
  ReadResult,
  RegisteredTool,
} from "@alfred/assistant/tool-runtime";
import {
  fetchChatHistory,
  liveTool,
  readResult,
  runContextSearch,
  searchChatHistory,
} from "@alfred/assistant/tool-runtime";
import { chatFetchEvidence, chatSearchEvidence } from "./system-read-evidence";

/**
 * `alfred.record.find` result: the packed context read, or the keyword search of one thread.
 * `mode` tells them apart: only the thread search has it.
 */
export type RecordFindResult = ContextSearchToolResult | ChatHistorySearchResult;

/**
 * Whether a source returns text from outside Alfred and the model (ADR-0130 decision 3): mail,
 * documents, provider records, work-object state, and Drive files. Chat and memory echo the user
 * and the model, so they do not. A new source must take a side here.
 */
const SOURCE_IS_OUTSIDE_TEXT = {
  documents: true,
  "object-state": true,
  drive: true,
  chat: false,
  memory: false,
} as const satisfies Record<RecordSource, boolean>;

/**
 * `alfred.record.find` (run-surface.md decisions 9, 22, and 23) and `alfred.record.get` (decision
 * 24). One noun for what came in. A chat read is scoped to the user, not to the run's thread, so
 * it works in any run; only `thread: "current"` needs a live chat. The context read forwards
 * through the `SystemToolContextSearchAdapter` seam, because `@alfred/assistant/context-search`
 * reaches the database (ADR-0089). An empty read is a success, so the model can still drill into a
 * provider tool.
 */
export const recordTools: readonly RegisteredTool[] = [
  liveTool({
    integration: "system",
    name: "alfred.record.find",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    // A URL in the result is an integrations.web.fetch source (ADR-0130 decision 3) only when the
    // call names one outside source. A read of all sources mixes in chat and memory, and the
    // thread search reads chat, so their results echo the model.
    outsideText: (input) =>
      input.thread === undefined &&
      input.source !== undefined &&
      SOURCE_IS_OUTSIDE_TEXT[input.source],
    staging: "fast_path",
    // Kernel: the chat prompt names it as the first pass, so it must exist on turn one.
    availability: { surface: "kernel" },
    description:
      "One bounded read of what came in: your memory of the user, their past chats with you (the user's words, and your earlier replies, which are not evidence), their ingested documents and attachments, known work-object state, and live Drive files. Use it as the first pass for a question that may need evidence assembled across sources — 'what do we know about X', 'what did Y change last week'. It returns bounded, cited snippets with a note for any source that had nothing, failed, or was skipped; never full documents. Cite a document's page as 'page N' only when the snippet names it. For an action, use the provider-specific tools. An empty or thin result is a real answer, not a dead end: drill into a provider or the live web next.",
    inputSchema: recordFindInput,
    execute: async (input, ctx): Promise<ReadResult<RecordFindResult>> => {
      if (input.thread !== undefined) {
        // `current` is the live chat of this call: a run with no chat has no current thread. Any
        // other value is a thread id, and the search checks that the thread is the user's.
        const threadId = input.thread === "current" ? ctx.chat?.threadId : input.thread;

        const output: ChatHistorySearchResult =
          threadId === undefined
            ? {
                ok: false,
                mode: "search",
                error: "thread 'current' needs a live chat; this run has none",
              }
            : await searchChatHistory({
                userId: ctx.userId,
                threadId,
                input: { query: input.query, limit: input.limit },
              });

        return readResult(output, chatSearchEvidence(output));
      }

      const { thread: _thread, ...search } = input;

      return await runContextSearch({
        input: search,
        context: {
          userId: ctx.userId,
          runId: ctx.runId,
          stepId: ctx.stepId,
          toolCallId: ctx.toolCallId,
        },
      });
    },
    // The evidence record (ADR-0124): the context result is packed text, so the adapter states
    // one reference for each included card beside it.
    readEvidence: "returned_by_execute",
  }),
  liveTool({
    integration: "system",
    name: "alfred.record.get",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    description:
      "Read one item in full by its stable ID: a message, a tool call, or an attachment from any of the user's threads (for example a message id from a <recalled_chats> block or a past-chat citation). Use it when an excerpt or the conversation summary is not enough.",
    // Kernel: the chat prompt names it, so a lazy load would cost a cache bust.
    availability: { surface: "kernel" },
    inputSchema: recordGetInput,
    execute: async (input, ctx): Promise<ChatHistoryFetchResult> =>
      fetchChatHistory({ userId: ctx.userId, input }),
    readEvidence: chatFetchEvidence,
  }),
];
