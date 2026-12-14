import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import type { ChatRecordGetInput } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { chatAttachments, chatMessages, chatThreads, user } from "@alfred/db/schemas";
import { like } from "drizzle-orm";

import {
  CHAT_HISTORY_EXCERPT_CHARS,
  fetchChatHistory,
  searchChatHistory,
} from "@alfred/assistant/chat/chat-history-retrieval";
import type { ChatHistoryFetchResult } from "@alfred/assistant/tool-runtime";
import { dbBackedSkip } from "../support/db-backed";

const at = new Date("2026-07-12T00:00:00.000Z");

/** The evidence of a found fetch. Any other result fails the test. */
function foundEvidence(result: ChatHistoryFetchResult) {
  assert.ok(result.found, `expected a found fetch, got ${JSON.stringify(result)}`);

  return result.result;
}

describe("user-scoped chat history retrieval", () => {
  test("passes authenticated ownership scope to search and bounds results", async () => {
    let scope: unknown;

    const result = await searchChatHistory(
      {
        userId: "user_1",
        threadId: "thread_1",
        input: { query: "deployment", limit: 2 },
      },
      {
        threadOfUser: async () => true,
        searchMessages: async (args) => {
          scope = args;

          return [
            { id: "m3", role: "assistant", content: "three", toolCalls: null, createdAt: at },
            { id: "m2", role: "user", content: "two", toolCalls: null, createdAt: at },
            { id: "m1", role: "user", content: "one", toolCalls: null, createdAt: at },
          ];
        },
      },
    );

    assert.deepEqual(scope, {
      userId: "user_1",
      threadId: "thread_1",
      query: "deployment",
      limit: 2,
    });
    assert.ok(result.ok, "the search succeeds");
    assert.equal(result.results.length, 2);
  });

  test("returns explicit truncation metadata and strips NUL characters", async () => {
    const result = await fetchChatHistory(
      {
        userId: "user_1",
        input: { kind: "message", id: "m1" },
      },
      {
        fetchMessage: async () => ({
          id: "m1",
          role: "user",
          content: `safe\u0000${"x".repeat(CHAT_HISTORY_EXCERPT_CHARS + 20)}`,
          toolCalls: null,
          createdAt: at,
        }),
      },
    );

    const evidence = foundEvidence(result);
    assert.ok(evidence.kind === "message", "the fetch returns message evidence");
    const { content } = evidence;

    assert.equal(content.text.includes("\u0000"), false);
    assert.equal(content.text.length, CHAT_HISTORY_EXCERPT_CHARS);
    assert.equal(content.truncated, true);
  });

  test("fetches one sanitized tool outcome by stable id", async () => {
    const result = await fetchChatHistory(
      {
        userId: "user_1",
        input: { kind: "tool_call", id: "call_1" },
      },
      {
        fetchToolCall: async () => ({
          id: "m2",
          role: "assistant",
          content: "",
          createdAt: at,
          toolCalls: [
            {
              toolCallId: "call_1",
              toolName: "github.get_issue",
              status: "succeeded",
              argsPreview: '{"issue":485}',
              resultPreview: "done",
              sanitized: true,
            },
          ],
        }),
      },
    );

    const evidence = foundEvidence(result);
    assert.ok(evidence.kind === "tool_call", "the fetch returns tool-call evidence");
    assert.equal(evidence.id, "call_1");
    assert.equal(evidence.sanitized, true);
  });

  test("returns a bounded attachment representation without leaking its storage key", async () => {
    const result = await fetchChatHistory(
      {
        userId: "user_1",
        input: { kind: "attachment", id: "att_1" },
      },
      {
        fetchAttachment: async () => ({
          id: "att_1",
          messageId: "m1",
          name: "notes.pdf",
          mime: "application/pdf",
          status: "ready",
          degradedText: "Extracted notes",
          failureReason: null,
          createdAt: at,
          representation: {
            schemaVersion: 1,
            attachmentId: "att_1",
            messageId: "m1",
            mime: "application/pdf",
            visualDescription: null,
            ocrText: `Exact OCR ${"x".repeat(CHAT_HISTORY_EXCERPT_CHARS + 20)}`,
            salientEntities: [],
            evidence: [],
          },
        }),
      },
    );

    assert.equal(JSON.stringify(result).includes("storageKey"), false);
    const evidence = foundEvidence(result);
    assert.ok(evidence.kind === "attachment", "the fetch returns attachment evidence");
    assert.equal(evidence.messageId, "m1");

    const { representation } = evidence;
    assert.ok(representation, "the attachment carries a representation excerpt");

    assert.equal(representation.text.length, CHAT_HISTORY_EXCERPT_CHARS);
    assert.equal(representation.truncated, true);
    assert.ok(representation.originalChars > CHAT_HISTORY_EXCERPT_CHARS);
  });

  test("does not disclose whether an out-of-scope id exists", async () => {
    const result = await fetchChatHistory(
      {
        userId: "user_1",
        input: { kind: "message", id: "other_thread_message" },
      },
      { fetchMessage: async () => null },
    );

    assert.deepEqual(result, {
      ok: true,
      mode: "fetch",
      found: false,
      kind: "message",
      id: "other_thread_message",
    });
  });
});

const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-chathist-scope-";

/** The ids of one seeded thread: a message with one tool call, and an attachment on it. */
interface SeededThread {
  userId: string;
  threadId: string;
  messageId: string;
  toolCallId: string;
  attachmentId: string;
}

/** A user with one thread that holds the word "marmalade". */
async function seedUserThread(deletedAt: Date | null): Promise<SeededThread> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  const threadId = `thread_${randomUUID()}`;
  const messageId = `msg_${randomUUID()}`;
  const toolCallId = `call_${randomUUID()}`;
  const attachmentId = `att_${randomUUID()}`;

  await db()
    .insert(user)
    .values({ id: userId, name: "Chat History Test", email: `${userId}@example.test` });
  await db().insert(chatThreads).values({ id: threadId, userId, deletedAt });
  await db()
    .insert(chatMessages)
    .values({
      id: messageId,
      userId,
      threadId,
      role: "assistant",
      content: "The marmalade plan is on track.",
      toolCalls: [{ toolCallId, toolName: "alfred.todos.list", status: "succeeded" }],
    });
  await db().insert(chatAttachments).values({
    id: attachmentId,
    userId,
    messageId,
    storageKey: "test/key",
    name: "notes.txt",
    mime: "text/plain",
    size: 10,
    status: "ready",
    degradedText: "marmalade notes",
  });

  return { userId, threadId, messageId, toolCallId, attachmentId };
}

/** Each `alfred.record.get` input for the items of one thread. */
function itemInputs(thread: SeededThread): ChatRecordGetInput[] {
  return [
    { kind: "message", id: thread.messageId },
    { kind: "tool_call", id: thread.toolCallId },
    { kind: "attachment", id: thread.attachmentId },
  ];
}

// Owner decision 2026-12-11 (run-surface.md decisions 23 and 24): a chat read is scoped to the
// user, not to the thread of the run. The user check lives in SQL, so the rows go through
// Postgres. Skipped without `DATABASE_URL`.
describe("the user scope of chat history (DB-backed)", { skip: SKIP }, () => {
  let owner: SeededThread;
  let other: SeededThread;

  before(async () => {
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
    // The owner's thread is deleted: it must stay readable.
    owner = await seedUserThread(new Date("2026-12-01T00:00:00.000Z"));
    other = await seedUserThread(null);
  });

  after(async () => {
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
    await closeConnections();
  });

  test("a thread of another user and an unknown thread give the same not-found error", async () => {
    // The premise: the other user's own search finds the message.
    const own = await searchChatHistory({
      userId: other.userId,
      threadId: other.threadId,
      input: { query: "marmalade", limit: 5 },
    });

    assert.ok(own.ok, "the other user reads their own thread");
    assert.equal(own.results.length, 1);

    const unknownThreadId = `thread_${randomUUID()}`;

    for (const threadId of [other.threadId, unknownThreadId]) {
      const result = await searchChatHistory({
        userId: owner.userId,
        threadId,
        input: { query: "marmalade", limit: 5 },
      });

      assert.deepEqual(result, {
        ok: false,
        mode: "search",
        error: `thread '${threadId}' not found`,
      });
    }
  });

  test("an item of another user is not found, the same as an unknown id", async () => {
    for (const input of itemInputs(other)) {
      // The premise: the other user's own fetch finds the item.
      const own = await fetchChatHistory({ userId: other.userId, input });
      assert.equal(own.found, true, `the other user reads their own ${input.kind}`);

      const unknownId = `unknown_${randomUUID()}`;

      for (const id of [input.id, unknownId]) {
        const result = await fetchChatHistory({ userId: owner.userId, input: { ...input, id } });

        assert.deepEqual(result, { ok: true, mode: "fetch", found: false, kind: input.kind, id });
      }
    }
  });

  test("a deleted thread of the user stays readable, with its mark", async () => {
    const search = await searchChatHistory({
      userId: owner.userId,
      threadId: owner.threadId,
      input: { query: "marmalade", limit: 5 },
    });

    assert.ok(search.ok, "the search of a deleted thread succeeds");
    assert.equal(search.results.length, 1);
    assert.equal(search.results[0]?.threadDeletedAt, "2026-12-01T00:00:00.000Z");

    for (const input of itemInputs(owner)) {
      const evidence = foundEvidence(await fetchChatHistory({ userId: owner.userId, input }));
      assert.equal(evidence.kind, input.kind);
    }
  });
});
