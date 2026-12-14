import type {
  ChatHistoryAttachmentEvidence,
  ChatHistoryFetchResult,
  ChatHistoryMessageEvidence,
  ChatHistorySearchRequest,
  ChatHistorySearchResult,
} from "@alfred/assistant/tool-runtime";
import type { ChatRecordGetInput } from "@alfred/contracts";
import type { ChatMessageToolCall, ChatThread } from "@alfred/db/schemas";
import { db } from "@alfred/db";
import { escapeLike } from "@alfred/db/helpers";
import {
  chatAttachmentRepresentations,
  chatAttachments,
  chatMessages,
  chatThreads,
} from "@alfred/db/schemas";
import { and, desc, eq, ilike, sql } from "drizzle-orm";
import {
  CHAT_ATTACHMENT_REPRESENTATION_VERSION,
  chatAttachmentRepresentationSchema,
} from "./attachments";

const CHAT_HISTORY_RESULT_LIMIT = 10;

export const CHAT_HISTORY_EXCERPT_CHARS = 4_000;

type MessageRow = {
  id: string;
  threadId: string;
  threadDeletedAt: ChatThread["deletedAt"];
  role: "user" | "assistant";
  content: string;
  toolCalls: ChatMessageToolCall[] | null;
  createdAt: Date;
};

type AttachmentRow = {
  id: string;
  messageId: string;
  name: string;
  mime: string;
  status: string;
  degradedText: string | null;
  failureReason: string | null;
  createdAt: Date;
  representation?: unknown;
};

export interface ChatHistoryRetrievalDependencies {
  threadOfUser?: (args: { userId: string; threadId: string }) => Promise<boolean>;
  searchMessages?: (args: {
    userId: string;
    threadId: string;
    query: string;
    limit: number;
  }) => Promise<MessageRow[]>;
  fetchMessage?: (args: { userId: string; id: string }) => Promise<MessageRow | null>;
  fetchToolCall?: (args: { userId: string; id: string }) => Promise<MessageRow | null>;
  fetchAttachment?: (args: { userId: string; id: string }) => Promise<AttachmentRow | null>;
}

/**
 * Authenticated access to raw evidence behind a lossy summary or an excerpt: the keyword search
 * of one thread of the user, for `alfred.record.find` with `thread` (run-surface.md decision 23).
 * A thread that does not exist and a thread of another user give the same error, so the result
 * never tells whether another user's thread exists. A deleted thread stays readable, and each
 * message carries its mark, as recall reads it (journal.md section 3).
 */
export async function searchChatHistory(
  args: { userId: string; threadId: string; input: ChatHistorySearchRequest },
  dependencies: ChatHistoryRetrievalDependencies = {},
): Promise<ChatHistorySearchResult> {
  const { query } = args.input;

  const owned = await (dependencies.threadOfUser ?? threadOfUser)({
    userId: args.userId,
    threadId: args.threadId,
  });

  if (!owned) return { ok: false, mode: "search", error: `thread '${args.threadId}' not found` };

  const limit = Math.min(Math.max(args.input.limit, 1), CHAT_HISTORY_RESULT_LIMIT);

  const rows = await (dependencies.searchMessages ?? searchMessages)({
    userId: args.userId,
    threadId: args.threadId,
    query,
    limit,
  });

  const results = rows.slice(0, limit).map(messageEvidence);

  return { ok: true, mode: "search", query, matchCount: results.length, results };
}

/**
 * One item by its stable id, for `alfred.record.get` (run-surface.md decision 24): a message, a
 * tool call, or an attachment from any thread of the user. Each query joins the thread and
 * filters on its owner, so an id of another user is `found: false`, the same as an id that does
 * not exist. An item of a deleted thread stays readable; a message carries the mark, as recall
 * reads it (journal.md section 3).
 */
export async function fetchChatHistory(
  args: { userId: string; input: ChatRecordGetInput },
  dependencies: ChatHistoryRetrievalDependencies = {},
): Promise<ChatHistoryFetchResult> {
  const { kind, id } = args.input;

  if (kind === "attachment") {
    const row = await (dependencies.fetchAttachment ?? fetchAttachment)({
      userId: args.userId,
      id,
    });

    return row
      ? { ok: true, mode: "fetch", found: true, result: attachmentEvidence(row) }
      : { ok: true, mode: "fetch", found: false, kind, id };
  }

  const loader =
    kind === "message"
      ? (dependencies.fetchMessage ?? fetchMessage)
      : (dependencies.fetchToolCall ?? fetchToolCall);

  const row = await loader({ userId: args.userId, id });

  if (!row) return { ok: true, mode: "fetch", found: false, kind, id };

  if (kind === "message") {
    return { ok: true, mode: "fetch", found: true, result: messageEvidence(row) };
  }

  const call = row.toolCalls?.find((candidate) => candidate.toolCallId === id);

  return call
    ? {
        ok: true,
        mode: "fetch",
        found: true,
        result: {
          kind: "tool_call",
          id: call.toolCallId,
          messageId: row.id,
          createdAt: row.createdAt.toISOString(),
          toolName: call.toolName,
          status: call.status,
          args: excerpt(call.argsPreview ?? ""),
          outcome: excerpt(call.resultPreview ?? ""),
          sanitized: call.sanitized ?? false,
        },
      }
    : { ok: true, mode: "fetch", found: false, kind, id };
}

function messageEvidence(row: MessageRow): ChatHistoryMessageEvidence {
  return {
    kind: "message",
    id: row.id,
    threadId: row.threadId,
    threadDeletedAt: row.threadDeletedAt?.toISOString() ?? null,
    role: row.role,
    createdAt: row.createdAt.toISOString(),
    content: excerpt(row.content),
    toolCallIds: (row.toolCalls ?? [])
      .map((call) => call.toolCallId)
      .slice(0, CHAT_HISTORY_RESULT_LIMIT),
  };
}

function attachmentEvidence(row: AttachmentRow): ChatHistoryAttachmentEvidence {
  const parsed = chatAttachmentRepresentationSchema.safeParse(row.representation);

  return {
    kind: "attachment",
    id: row.id,
    messageId: row.messageId,
    createdAt: row.createdAt.toISOString(),
    name: row.name,
    mime: row.mime,
    status: row.status,
    extractedText: excerpt(row.degradedText ?? ""),
    representation: parsed.success ? excerpt(JSON.stringify(parsed.data)) : null,
    failureReason: row.failureReason ? excerpt(row.failureReason) : null,
  };
}

function excerpt(value: string) {
  const clean = value.replaceAll("\u0000", "");

  return {
    text: clean.slice(0, CHAT_HISTORY_EXCERPT_CHARS),
    truncated: clean.length > CHAT_HISTORY_EXCERPT_CHARS,
    originalChars: clean.length,
  };
}

const messageColumns = {
  id: chatMessages.id,
  threadId: chatMessages.threadId,
  threadDeletedAt: chatThreads.deletedAt,
  role: chatMessages.role,
  content: chatMessages.content,
  toolCalls: chatMessages.toolCalls,
  createdAt: chatMessages.createdAt,
};

/** Whether the thread exists and belongs to the user. A deleted thread counts. */
async function threadOfUser(args: { userId: string; threadId: string }) {
  const [row] = await db()
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(and(eq(chatThreads.id, args.threadId), eq(chatThreads.userId, args.userId)))
    .limit(1);

  return row !== undefined;
}

async function searchMessages(args: {
  userId: string;
  threadId: string;
  query: string;
  limit: number;
}) {
  return db()
    .select(messageColumns)
    .from(chatMessages)
    .innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId))
    .where(
      and(
        eq(chatThreads.userId, args.userId),
        eq(chatMessages.userId, args.userId),
        eq(chatMessages.threadId, args.threadId),
        ilike(chatMessages.content, `%${escapeLike(args.query)}%`),
      ),
    )
    .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
    .limit(args.limit);
}

/** One message of the user by its stable id, in any thread of the user. */
async function fetchMessage(args: { userId: string; id: string }) {
  const [row] = await db()
    .select(messageColumns)
    .from(chatMessages)
    .innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId))
    .where(
      and(
        eq(chatThreads.userId, args.userId),
        eq(chatMessages.userId, args.userId),
        eq(chatMessages.id, args.id),
      ),
    )
    .limit(1);

  return row ?? null;
}

/**
 * The message of the user that holds the tool call, in any thread of the user. The containment
 * test has no index, so it reads the messages of one user (`chat_messages_user_created_idx`).
 */
async function fetchToolCall(args: { userId: string; id: string }) {
  const [row] = await db()
    .select(messageColumns)
    .from(chatMessages)
    .innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId))
    .where(
      and(
        eq(chatThreads.userId, args.userId),
        eq(chatMessages.userId, args.userId),
        sql`${chatMessages.toolCalls} @> ${JSON.stringify([{ toolCallId: args.id }])}::jsonb`,
      ),
    )
    .limit(1);

  return row ?? null;
}

/** One attachment of the user by its stable id, in any thread of the user. */
async function fetchAttachment(args: { userId: string; id: string }) {
  const [row] = await db()
    .select({
      id: chatAttachments.id,
      messageId: chatAttachments.messageId,
      name: chatAttachments.name,
      mime: chatAttachments.mime,
      status: chatAttachments.status,
      degradedText: chatAttachments.degradedText,
      failureReason: chatAttachments.failureReason,
      createdAt: chatAttachments.createdAt,
      representation: chatAttachmentRepresentations.representation,
    })
    .from(chatAttachments)
    .innerJoin(chatMessages, eq(chatMessages.id, chatAttachments.messageId))
    .innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId))
    .leftJoin(
      chatAttachmentRepresentations,
      and(
        eq(chatAttachmentRepresentations.attachmentId, chatAttachments.id),
        eq(
          chatAttachmentRepresentations.representationVersion,
          CHAT_ATTACHMENT_REPRESENTATION_VERSION,
        ),
        eq(chatAttachmentRepresentations.status, "ready"),
      ),
    )
    .where(
      and(
        eq(chatThreads.userId, args.userId),
        eq(chatAttachments.userId, args.userId),
        eq(chatMessages.userId, args.userId),
        eq(chatAttachments.id, args.id),
      ),
    )
    .limit(1);

  return row ?? null;
}
