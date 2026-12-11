import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { closeConnections, db } from "@alfred/db";
import { chatMessages, chatThreads, user } from "@alfred/db/schemas";
import { like } from "drizzle-orm";

import { readSharedThreadPage, shareThread } from "@alfred/assistant/sharing";
import { dbBackedSkip } from "../support/db-backed";

const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-shared-card-line-";

const MODEL_LINE = "Private renewal terms for Acme from Jane";

// ADR-0102 amendment 2026-12-11: a shared thread publishes the code line of a `record.find` card,
// never the model line, which a model wrote from private snippets. The redaction runs at write
// time, so the row goes through Postgres. Skipped without `DATABASE_URL`.
describe("a shared thread and the record.find card line (DB-backed)", { skip: SKIP }, () => {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  const threadId = `thread_${randomUUID()}`;

  before(async () => {
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
    await db()
      .insert(user)
      .values({ id: userId, name: "Shared Card Line Test", email: `${userId}@example.test` });
    await db().insert(chatThreads).values({ id: threadId, userId, title: "Acme" });
    await db()
      .insert(chatMessages)
      .values({
        id: `msg_${randomUUID()}`,
        userId,
        threadId,
        role: "assistant",
        content: "Here is what I found.",
        toolCalls: [
          {
            toolCallId: `call_${randomUUID()}`,
            toolName: "alfred.record.find",
            status: "succeeded",
            resultPreview: JSON.stringify({
              ok: true,
              text: "[1] documents · Acme renewal terms from Jane",
              includedCount: 7,
              omittedCount: 3,
              truncated: true,
              sources: { documents: 4, chat: 3 },
            }),
            cardLine: MODEL_LINE,
          },
        ],
      });
  });

  after(async () => {
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
    await closeConnections();
  });

  test("the published card has the code line, and the model line is nowhere in the page", async () => {
    const share = await shareThread({ userId, threadId });
    const page = await readSharedThreadPage(share.urlSlug);

    assert.ok(page !== null);
    const [message] = page.messages;
    assert.ok(message !== undefined);
    assert.equal(message.toolCalls?.[0]?.cardLine, "7 results · documents, chat · 3 left out");
    assert.doesNotMatch(JSON.stringify(page), /Private renewal terms/);
  });
});
