import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { closeConnections, db } from "@alfred/db";
import { documents, emailTriage, user } from "@alfred/db/schemas";
import { ianaTimezoneSchema, TRIAGE_FALLBACK_MODEL, type TriageCategory } from "@alfred/contracts";
import { inArray, like } from "drizzle-orm";

import { closeReplicachePokeBridge } from "@alfred/assistant/realtime";
import { gatherBriefing } from "@alfred/assistant/briefings/gather";
import { settings } from "@alfred/assistant/settings";
import { isQuietMorning } from "@alfred/assistant/briefings/read";
import { closeRedis } from "@alfred/db/redis";
import { dbBackedSkip } from "../support/db-backed";

/**
 * Real rows through {@link gatherBriefing} into {@link isQuietMorning} (ADR-0064).
 * The smoke run cannot cover this: it uses `reason: "forced"`, which skips the gate.
 */

const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-briefing-suppress-gather-";

const createdUserIds: string[] = [];

const WINDOW_START = new Date("2026-06-27T00:00:00.000Z");

const WINDOW_END = new Date("2026-06-28T00:00:00.000Z");

const TIMEZONE = ianaTimezoneSchema.parse("Asia/Kolkata");

async function seedUser(): Promise<string> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Suppression Gather Test", email: `${userId}@example.test` });

  return userId;
}

async function seedEmail(args: {
  userId: string;
  from: string;
  subject: string;
  category: TriageCategory;
  snippet?: string;
  ingestedAt?: Date;
  model?: string;
}): Promise<string> {
  const threadId = `thread_${randomUUID().slice(0, 12)}`;
  const docId = `doc_${randomUUID().slice(0, 12)}`;
  const at = args.ingestedAt ?? new Date("2026-06-27T09:00:00.000Z");
  await db()
    .insert(documents)
    .values({
      id: docId,
      userId: args.userId,
      source: "gmail",
      sourceId: `msg_${randomUUID()}`,
      sourceThreadId: threadId,
      title: args.subject,
      content: "fixture body",
      contentHash: `hash_${randomUUID()}`,
      authoredAt: at,
      ingestedAt: at,
      metadata: { from: args.from, snippet: args.snippet ?? args.subject },
    });
  await db()
    .insert(emailTriage)
    .values({
      userId: args.userId,
      sourceThreadId: threadId,
      category: args.category,
      confidence: 0.9,
      model: args.model ?? "test",
      documentId: docId,
    });

  return docId;
}

async function gateFor(userId: string): Promise<{
  demandingCount: number | undefined;
  emailCount: number;
  quiet: boolean;
}> {
  const { gather } = await gatherBriefing({
    userId,
    settings: settings({ userId }),
    briefingDate: "2026-06-27",
    slot: "morning",
    timezone: TIMEZONE,
    windowStart: WINDOW_START,
    windowEnd: WINDOW_END,
  });

  const demandingCount = gather.day_shape?.demandingEmailCount;

  const emailCount = Object.values(gather.email.categories).reduce(
    (sum, items) => sum + items.length,
    0,
  );

  const quiet = isQuietMorning({
    demandingEmailCount: demandingCount,
    emailCount,
    activityCount: 0,
    meetingCount: 0,
    brokenConnectionCount: 0,
    activityGapCount: 0,
    officialWarningCount: 0,
    unjudgedEmailCount: gather.day_shape?.unjudgedEmailCount ?? 0,
  });

  return { demandingCount, emailCount, quiet };
}

describe("morning suppression gate over gathered rows (DB-backed)", { skip: SKIP }, () => {
  before(async () => {
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
  });

  after(async () => {
    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeReplicachePokeBridge();
    await closeRedis();
    await closeConnections();
  });

  test("a quiet day of sub-cutoff items suppresses (the $6.79 receipt case)", async () => {
    const userId = await seedUser();
    await seedEmail({
      userId,
      from: "Railway <billing@railway.app>",
      subject: "Your receipt for $6.79",
      category: "receipt",
    });
    await seedEmail({
      userId,
      from: "Organizer <organizer@acme.com>",
      subject: "Weekly sync",
      category: "meeting",
    });
    await seedEmail({
      userId,
      from: "Substack <digest@substack.com>",
      subject: "This week in X",
      category: "fyi",
    });

    const gate = await gateFor(userId);
    // Receipt and meeting sit below the 0.6 cutoff; fyi is not a priority bucket.
    assert.equal(gate.emailCount, 2);
    assert.equal(gate.demandingCount, 0);
    assert.equal(gate.quiet, true);
  });

  test("a mail that the classifier failed to judge wakes the morning", async () => {
    const userId = await seedUser();
    await seedEmail({
      userId,
      from: "Colleague <colleague@acme.com>",
      subject: "Production is down",
      category: "fyi",
      model: TRIAGE_FALLBACK_MODEL,
    });

    const gate = await gateFor(userId);
    assert.equal(gate.demandingCount, 0);
    assert.equal(gate.quiet, false);
  });

  test("a payment failure wakes the morning instead of being silently suppressed", async () => {
    const userId = await seedUser();
    await seedEmail({
      userId,
      from: "Railway <billing@railway.app>",
      subject: "Payment failed - update your card",
      snippet: "We were unable to process your payment. Please update your billing card.",
      category: "receipt",
    });

    const gate = await gateFor(userId);
    assert.equal(gate.demandingCount, 1);
    assert.equal(gate.quiet, false);
  });

  test("a demanding email from an unscored human wakes the morning (send)", async () => {
    const userId = await seedUser();
    await seedEmail({
      userId,
      from: "Colleague <colleague@acme.com>",
      subject: "Can you review this before EOD?",
      category: "action",
    });

    const gate = await gateFor(userId);
    assert.equal(gate.demandingCount, 1);
    assert.equal(gate.quiet, false);
  });

  test("KNOWN GAP (#259): a mixed day with an over-tagged bulk action still sends", async () => {
    // A known trade-off (#259): nothing demotes a one-off bulk digest tagged action_needed yet.
    // Flip this on purpose if that changes.
    const userId = await seedUser();
    await seedEmail({
      userId,
      from: "Railway <billing@railway.app>",
      subject: "Your receipt for $6.79",
      category: "receipt",
    });
    await seedEmail({
      userId,
      from: "GitHub <notifications@github.com>",
      subject: "Weekly Dependabot digest",
      category: "action",
    });

    const gate = await gateFor(userId);
    assert.equal(gate.demandingCount, 1);
    assert.equal(gate.quiet, false);
  });
});
