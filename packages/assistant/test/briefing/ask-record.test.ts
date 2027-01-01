import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import {
  parseIanaTimezone,
  type BriefingAskMention,
  type BriefingAskRecord,
} from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import {
  briefingAskLedgers,
  briefingAskMentions,
  briefingAsks,
  briefings,
  user,
} from "@alfred/db/schemas";
import { parseLocalDateKey } from "@alfred/assistant/time";
import { eq, inArray } from "drizzle-orm";

import { claimDraftAsks, readAskStandings } from "../../src/briefings/ask-store";
import { markBriefingSent } from "../../src/briefings/store";
import { dbBackedSkip } from "../support/db-backed";

/** The record that decides if a briefing may name an ask again (ADR-0139 decision 10). */

const SKIP = dbBackedSkip("database");

const ZONE = parseIanaTimezone("Asia/Kolkata");

const ID_PREFIX = "test-ask-record-";

const createdUserIds: string[] = [];

/** A user whose ask was new on March 1, so its one reminder is due on March 4. */
async function seedDueAsk() {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Ask Test User", email: `${userId}@example.test` });

  const briefing = (day: string, slot: "morning" | "evening", status: "sent" | "composed") => ({
    id: `${userId}:${day}:${slot}`,
    userId,
    briefingDate: day,
    slot,
    timezone: ZONE,
    status,
  });

  const first = briefing("2027-03-01", "morning", "sent");
  const morning = briefing("2027-03-04", "morning", "composed");
  const evening = briefing("2027-03-04", "evening", "composed");
  await db().insert(briefings).values([first, morning, evening]);

  const askId = `${userId}:ask`;
  const told = new Date("2027-03-01T02:00:00Z");
  await db().insert(briefingAskLedgers).values({ userId });
  await db()
    .insert(briefingAsks)
    .values({ id: askId, userId, summary: "first", evidence: ["doc_1"], newsAsOf: told });
  await db()
    .insert(briefingAskMentions)
    .values({ askId, briefingId: first.id, reason: "new", mentionedAt: told });

  return { userId, askId, morning: morning.id, evening: evening.id };
}

type Seeded = Awaited<ReturnType<typeof seedDueAsk>>;

function mention(
  askId: string,
  reason: BriefingAskMention["reason"],
  evidence: string[] = [],
): BriefingAskMention {
  const summary = evidence.join() || "first";

  return { askId, reason, evidence, summary, anchor: "x", deadline: null, ended: false };
}

const record = (part: Partial<BriefingAskRecord>): BriefingAskRecord => ({
  mentions: [],
  notes: [],
  letGo: [],
  ...part,
});

const claim = (seeded: Seeded, briefingId: string, asks: BriefingAskRecord) =>
  claimDraftAsks({
    userId: seeded.userId,
    briefingId,
    today: parseLocalDateKey("2027-03-04"),
    timezone: ZONE,
    record: asks,
  });

describe("the ask record (DB-backed)", { skip: SKIP }, () => {
  after(async () => {
    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeConnections();
  });

  test("two slots cannot both give the one reminder, and a failed slot gives it back", async () => {
    const seeded = await seedDueAsk();
    const reminder = record({ mentions: [mention(seeded.askId, "reminder")] });

    const [morning, evening] = await Promise.all([
      claim(seeded, seeded.morning, reminder),
      claim(seeded, seeded.evening, reminder),
    ]);

    assert.notEqual(morning, evening);

    const [winner, loser] = morning
      ? [seeded.morning, seeded.evening]
      : [seeded.evening, seeded.morning];

    await db().update(briefings).set({ status: "failed" }).where(eq(briefings.id, winner));
    assert.equal(await claim(seeded, loser, reminder), true);
  });

  test("an ask that the composer let go is not due in the next slot", async () => {
    const seeded = await seedDueAsk();

    assert.equal(await claim(seeded, seeded.morning, record({ letGo: [seeded.askId] })), true);

    const [standing] = await readAskStandings({
      userId: seeded.userId,
      briefingId: seeded.evening,
      today: parseLocalDateKey("2027-03-04"),
      timezone: ZONE,
      exec: db(),
    });

    assert.equal(standing?.reminderDue, false);
    assert.equal(standing.ask.ended, false);
  });

  test("a second write of a sent briefing does not undo newer news", async () => {
    const seeded = await seedDueAsk();

    const sendNews = (briefingId: string, at: string, key: string) =>
      markBriefingSent({
        briefingId,
        emailSendId: null,
        watermarkAt: new Date(at),
        accepted: {
          at,
          headline: "News",
          bodyMarkdown: "News.",
          surfacedDocumentIds: [],
          asks: record({ mentions: [mention(seeded.askId, "changed", [key])] }),
        },
      });

    const read = () => db().select().from(briefingAsks).where(eq(briefingAsks.id, seeded.askId));

    await sendNews(seeded.morning, "2027-03-04T02:00:00.000Z", "doc_2");
    await sendNews(seeded.evening, "2027-03-04T14:00:00.000Z", "doc_3");
    const before = await read();
    await sendNews(seeded.morning, "2027-03-04T02:00:00.000Z", "doc_2");

    assert.equal(before[0]?.summary, "doc_3");
    assert.deepEqual(await read(), before);
  });
});
