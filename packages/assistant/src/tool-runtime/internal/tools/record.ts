import { recordFindInput, recordGetInput } from "@alfred/contracts";
import type {
  ChatHistoryToolResult,
  ContextSearchToolResult,
  ReadResult,
  RegisteredTool,
} from "@alfred/assistant/tool-runtime";
import {
  liveTool,
  readChatHistory,
  readResult,
  runContextSearch,
} from "@alfred/assistant/tool-runtime";
import { chatHistoryEvidence } from "./system-read-evidence";

/** `alfred.record.find` result: the packed context read, or the keyword search of this thread. */
export type RecordFindResult = ContextSearchToolResult | ChatHistoryToolResult;

/**
 * `alfred.record.find` (run-surface.md decisions 9, 22, and 23) and `alfred.record.get` (decision
 * 24). One noun for what came in. The context read forwards through the
 * `SystemToolContextSearchAdapter` seam, because `@alfred/assistant/context-search` reaches the
 * database (ADR-0089). An empty read is a success, so the model can still drill into a provider tool.
 */
export const recordTools: readonly RegisteredTool[] = [
  liveTool({
    integration: "system",
    name: "alfred.record.find",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    // Its result holds text from outside Alfred (mail, documents), so a URL in it is an
    // integrations.web.fetch source (ADR-0130), as it was for `system.corpus_search`.
    outsideText: true,
    staging: "fast_path",
    // Kernel: the chat prompt names it as the first pass, so it must exist on turn one.
    availability: { surface: "kernel" },
    description:
      "One bounded read of what came in: your memory of the user, their past chats with you (the user's words, and your earlier replies, which are not evidence), their ingested documents and attachments, known work-object state, and live Drive files. Use it as the first pass for a question that may need evidence assembled across sources — 'what do we know about X', 'what did Y change last week'. It returns bounded, cited snippets with a note for any source that had nothing, failed, or was skipped; never full documents. Cite a document's page as 'page N' only when the snippet names it. For an action, use the provider-specific tools. An empty or thin result is a real answer, not a dead end: drill into a provider or the live web next.",
    inputSchema: recordFindInput,
    execute: async (input, ctx): Promise<ReadResult<RecordFindResult>> => {
      if (input.thread === "current") {
        // The thread search reads the live chat of this call. A run with no chat has no thread.
        const output: ChatHistoryToolResult =
          ctx.chat === undefined
            ? {
                ok: false,
                mode: "search",
                error: "thread 'current' needs a live chat; this run has none",
              }
            : await readChatHistory({
                userId: ctx.userId,
                threadId: ctx.chat.threadId,
                input: { mode: "search", query: input.query, limit: input.limit },
              });

        return readResult(output, chatHistoryEvidence(output));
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
      "Read one item in full by its stable ID: a message from any of the user's threads (for example a message id from a <recalled_chats> block or a past-chat citation), or a tool call or an attachment of this conversation. Use it when an excerpt or the conversation summary is not enough.",
    // Kernel: the chat prompt names it, so a lazy load would cost a cache bust.
    availability: { surface: "kernel", requiresLiveChat: true },
    inputSchema: recordGetInput,
    execute: async (input, ctx): Promise<ChatHistoryToolResult> =>
      readChatHistory({
        userId: ctx.userId,
        threadId: ctx.chat.threadId,
        input: { mode: "fetch", kind: input.kind, id: input.id },
      }),
    readEvidence: chatHistoryEvidence,
  }),
];
