import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { ianaTimezoneSchema, listActivityInputSchema } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { documents, observations, user } from "@alfred/db/schemas";
import { and, eq } from "drizzle-orm";

import { objectStateStore, parseReceiptEvent } from "../../src/connections/object-state";
import { deliveryInstantFromDate } from "../../src/connections/object-state/test-support";
import { listActivity } from "../../src/knowledge/activity";
import { appendObservationFamilyMember } from "../../src/observations";
import { dbBackedSkip } from "../support/db-backed";

/** `listActivity` is the reader behind `alfred.activity.list` (ADR-0118 decision 6). */

const SKIP = dbBackedSkip("database");

describe("listActivity (DB-backed)", { skip: SKIP }, () => {
  const userId = `test-activity-list-${randomUUID()}`;
  const documentId = `doc-${randomUUID()}`;
  const receiptId = `evr-${randomUUID()}`;
  const accountId = "gh-test-account";
  const deliveredAt = new Date("2026-06-01T12:00:00Z");

  const window = {
    start: new Date("2026-06-01T00:00:00Z"),
    end: new Date("2026-06-02T00:00:00Z"),
  };

  let activityId: string;
  let factId: string;

  // One delivery gives an `activity` row and a `fact` row, and both name its document.
  before(async () => {
    await db()
      .insert(user)
      .values({ id: userId, name: "Test User", email: `${userId}@example.test` });
    await db().insert(documents).values({
      id: documentId,
      userId,
      source: "github",
      sourceId: receiptId,
      accountId,
      title: "PR 1",
      content: "opened PR 1",
      contentHash: documentId,
      authoredAt: deliveredAt,
    });

    const activity = await appendObservationFamilyMember({
      userId,
      source: "github",
      kind: "activity",
      occurredAt: deliveredAt,
      familyKey: "github:pull_request:1:opened",
      evidenceHash: receiptId,
      subjectIdentity: { kind: "user" },
      objectIdentity: { kind: "integration_object_key", value: "github:pull_request:1" },
      payload: {
        source: { kind: "integration", slug: "github" },
        verb: "opened",
        documentId,
        receiptId,
        accountId,
        actorLogin: "octocat",
      },
    });

    activityId = activity.observation.id;

    const event = parseReceiptEvent("github", "pull_request", {
      action: "opened",
      pull_request: { id: 1, number: 1, title: "PR 1", html_url: "https://github.com/o/r/pull/1" },
      repository: { full_name: "o/r", html_url: "https://github.com/o/r" },
    });

    assert.ok(event, "a pull_request body parses");
    await objectStateStore.applyEvent({
      userId,
      event,
      source: { kind: "integration", slug: "github" },
      account: { kind: "credential", accountId },
      evidence: { kind: "event_receipt", receiptId, documentId },
      deliveredAt: deliveryInstantFromDate(deliveredAt),
    });

    const [fact] = await db()
      .select({ id: observations.id })
      .from(observations)
      .where(and(eq(observations.userId, userId), eq(observations.kind, "fact")));

    assert.ok(fact, "the fold wrote a fact row");
    factId = fact.id;
  });

  after(async () => {
    await db().delete(user).where(eq(user.id, userId));
    await closeRedis();
    await closeConnections();
  });

  function list(input: { before?: string }) {
    return listActivity(
      { userId, window, timezone: ianaTimezoneSchema.parse("UTC") },
      listActivityInputSchema.parse(input),
    );
  }

  test("a fact row of the same delivery is not an act", async () => {
    const result = await list({});

    assert.ok(result.status === "listed");
    assert.deepEqual(
      result.items.map((item) => item.ref),
      [activityId],
    );
    assert.deepEqual(result.counts, { user: { opened: 1 }, other: {}, unreadable: 0 });
  });

  test("a fact row is not a cursor", async () => {
    assert.equal((await list({ before: factId })).status, "unknown_cursor");
    // The same call accepts an act, so the kind of the row makes the difference.
    assert.equal((await list({ before: activityId })).status, "listed");
  });
});
