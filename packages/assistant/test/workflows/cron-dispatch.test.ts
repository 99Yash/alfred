import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import {
  BRIEFING_WORKFLOW_SLUGS,
  FEATURE_FLAG_KEYS,
  parseIanaTimezone,
  type BriefingSlot,
  type BriefingStatus,
} from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { agentRuns, briefings, user, workflowRevisions, workflows } from "@alfred/db/schemas";
import { and, asc, eq, inArray, like } from "drizzle-orm";

import {
  dispatchDueCronWorkflows,
  seedBuiltinWorkflowsForUser,
} from "@alfred/assistant/automation";
import { NEW_REVISION_HOLD_MS } from "@alfred/assistant/automation/tick";
import { eveningRecapWorkflow, morningBriefingWorkflow } from "@alfred/assistant/briefings";
import { agentQueue } from "@alfred/assistant/execution/queue";
import { _resetRegistryForTests, registerRecipe } from "@alfred/assistant/execution/registry";
import { buildMemoryExtractionWorkflow } from "@alfred/assistant/knowledge";
import { settings } from "@alfred/assistant/settings";
import { gmailSenderAdapter } from "@alfred/assistant/triage";
import { dbBackedSkip } from "../support/db-backed";

/**
 * `workflows.tick` with the real briefing and memory modules (workflows.md §4). Each case gives the
 * tick its clock. The days are in the past on purpose: the rows of other suites are due in the
 * present, so no tick here can start one. A tick reads every user, so all tick cases are in this
 * file, and each assertion reads only the runs of its own user.
 */
const SKIP = dbBackedSkip("database+redis");

const ID_PREFIX = "test-cron-dispatch-";

const SERVER_ENV_FIXTURES = {
  BETTER_AUTH_SECRET: "test better auth secret with length",
  OAUTH_CREDENTIAL_KEK: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY",
  BETTER_AUTH_URL: "http://localhost:3001",
  ALFRED_ALLOWED_EMAIL: "test@example.com",
  RESEND_API_KEY: "test-resend",
  RESEND_FROM_EMAIL: "Alfred <noreply@example.com>",
  CLOUDFLARE_AI_GATEWAY_TOKEN: "test-cf-token",
  CLOUDFLARE_ACCOUNT_ID: "test-cf-account",
  CLOUDFLARE_GATEWAY_ID: "test-cf-gateway",
  GOOGLE_OAUTH_CLIENT_ID: "test-google-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "test-google-secret",
  GOOGLE_OAUTH_REDIRECT_URI: "http://localhost:3001/api/auth/callback/google",
  GITHUB_APP_ID: "1",
  GITHUB_APP_SLUG: "test-app",
  GITHUB_APP_CLIENT_ID: "test-github-client",
  GITHUB_APP_CLIENT_SECRET: "test-github-secret",
  GITHUB_APP_PRIVATE_KEY: "test-private-key",
  GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
  GITHUB_APP_REDIRECT_URI: "http://localhost:3001/api/integrations/github/callback",
} satisfies Record<string, string>;

const MEMORY_SLUG = "memory-extraction";

const DAY = "2020-03-10";

/** An instant of March 2020 in UTC, which is the zone of a user with no zone setting. */
const at = (time: string, day = DAY) => new Date(`${day}T${time}:00.000Z`);

const LONG_AGO = new Date("2020-01-01T00:00:00.000Z");

const createdUserIds: string[] = [];

interface SeedOptions {
  emailVerified?: boolean;
  preferences?: Record<string, string | number | boolean>;
}

async function insertUser(emailVerified: boolean): Promise<string> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Cron User", email: `${userId}@example.test`, emailVerified });

  return userId;
}

/** A user with the seeded rows, as at sign-up. The revisions are old, so none waits. */
async function seedUser({ emailVerified = true, preferences = {} }: SeedOptions = {}) {
  const userId = await insertUser(emailVerified);

  for (const [key, value] of Object.entries(preferences)) await setPreference(userId, key, value);

  await seedBuiltinWorkflowsForUser(userId);
  await stampRevisions(userId, LONG_AGO);

  return userId;
}

async function setPreference(userId: string, key: string, value: string | number | boolean) {
  await settings({ userId }).set(key, value);
}

async function stampRevisions(userId: string, createdAt: Date): Promise<void> {
  await db()
    .update(workflowRevisions)
    .set({ createdAt })
    .where(eq(workflowRevisions.userId, userId));
}

async function tick(...instants: Date[]): Promise<void> {
  for (const now of instants) await dispatchDueCronWorkflows(now);
}

async function runsOf(userId: string, slug: string) {
  return db()
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.userId, userId), eq(agentRuns.workflowSlug, slug)))
    .orderBy(asc(agentRuns.createdAt));
}

async function rowOf(userId: string, slug: string) {
  const [row] = await db()
    .select()
    .from(workflows)
    .where(and(eq(workflows.userId, userId), eq(workflows.slug, slug)));

  assert.ok(row, `no workflow row for ${slug}`);

  return row;
}

async function runCount(userId: string, slot: BriefingSlot): Promise<number> {
  return (await runsOf(userId, BRIEFING_WORKFLOW_SLUGS[slot])).length;
}

/** Puts the day's `briefings` row in `status`, as the steps of the run do. */
async function putBriefing(
  userId: string,
  status: BriefingStatus,
  slot: BriefingSlot = "morning",
  briefingDate = DAY,
): Promise<void> {
  await db()
    .insert(briefings)
    .values({ userId, briefingDate, slot, timezone: parseIanaTimezone("UTC"), status })
    .onConflictDoUpdate({
      target: [briefings.userId, briefings.briefingDate, briefings.slot],
      set: { status },
    });
}

async function endRuns(userId: string, status: "completed" | "failed"): Promise<void> {
  await db()
    .update(agentRuns)
    .set({ status, endedAt: new Date() })
    .where(eq(agentRuns.userId, userId));
}

describe(
  "the cron dispatch of the built-in and user rows (DB/Redis-backed)",
  { skip: SKIP },
  () => {
    before(async () => {
      for (const [key, value] of Object.entries(SERVER_ENV_FIXTURES)) process.env[key] ??= value;

      _resetRegistryForTests();
      registerRecipe(morningBriefingWorkflow);
      registerRecipe(eveningRecapWorkflow);
      registerRecipe(buildMemoryExtractionWorkflow(gmailSenderAdapter));
      await db()
        .delete(user)
        .where(like(user.id, `${ID_PREFIX}%`));
    });

    after(async () => {
      if (createdUserIds.length > 0) {
        const runs = await db()
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(inArray(agentRuns.userId, createdUserIds));

        for (const { id } of runs)
          await (await agentQueue.getJob("start", { runId: id }))?.remove();

        await db().delete(user).where(inArray(user.id, createdUserIds));
      }

      _resetRegistryForTests();
      await agentQueue.close();
      await closeRedis();
      await closeConnections();
    });

    test("a due briefing row starts one run with its input and its revision", async () => {
      const userId = await seedUser({ preferences: { timezone: "Asia/Kolkata" } });
      const slug = BRIEFING_WORKFLOW_SLUGS.morning;

      // 07:00 in Kolkata is 01:30 UTC.
      await tick(at("00:00"), at("01:29"));
      assert.equal(await runCount(userId, "morning"), 0);

      await tick(at("01:30"), at("01:31"));

      const runs = await runsOf(userId, slug);
      const row = await rowOf(userId, slug);
      assert.equal(runs.length, 1);
      const [run] = runs;
      assert.ok(run && row.publishedRevisionId);
      assert.equal(run.workflowRevisionId, row.publishedRevisionId);
      assert.equal(run.brief, `morning briefing for ${DAY} (cron)`);
      assert.deepEqual(run.trigger, { kind: "cron", scheduledFor: at("01:30").toISOString() });
      assert.partialDeepStrictEqual(run.state, {
        slot: "morning",
        reason: "cron",
        dryRun: false,
        briefingDate: DAY,
      });
      assert.deepEqual(row.nextRunAt, at("01:30", "2020-03-11"));
      assert.equal(await runCount(userId, "evening"), 0);
    });

    test("a flag that is off, or a user with no verified email, starts no run", async () => {
      const flagOff = await seedUser({
        preferences: { [FEATURE_FLAG_KEYS.morningBriefing]: false },
      });

      const unverified = await seedUser({ emailVerified: false });

      await tick(at("06:00"), at("07:00"));

      assert.equal(await runCount(flagOff, "morning"), 0);
      const pausedRow = await rowOf(flagOff, BRIEFING_WORKFLOW_SLUGS.morning);
      assert.equal(pausedRow.status, "paused");
      assert.equal(pausedRow.nextRunAt, null);

      assert.equal(await runCount(unverified, "morning"), 0);
      // The instant is used up: the row is not due again until the next day.
      const usedRow = await rowOf(unverified, BRIEFING_WORKFLOW_SLUGS.morning);
      assert.deepEqual(usedRow.nextRunAt, at("07:00", "2020-03-11"));
    });

    test("a late built-in row starts one run, for its newest instant", async () => {
      const userId = await seedUser();

      await tick(at("06:00"), at("08:00", "2020-03-13"), at("08:01", "2020-03-13"));

      // Memory extraction has no day rule and no guard of its own, so it shows the tick alone.
      for (const [slug, time] of [
        [BRIEFING_WORKFLOW_SLUGS.morning, "07:00"],
        [MEMORY_SLUG, "03:00"],
      ] as const) {
        const scheduledFor = at(time, "2020-03-13").toISOString();
        const runs = await runsOf(userId, slug);
        assert.deepEqual(
          runs.map((run) => run.trigger),
          [{ kind: "cron", scheduledFor }],
        );
        assert.deepEqual((await rowOf(userId, slug)).nextRunAt, at(time, "2020-03-14"));
      }
    });

    test("a briefing for a past day does not start", async () => {
      const userId = await seedUser();

      // The newest instant of the recap at 01:00 is 18:00 of the day before.
      await tick(at("17:00"), at("01:00", "2020-03-11"));

      assert.equal(await runCount(userId, "evening"), 0);
      const row = await rowOf(userId, BRIEFING_WORKFLOW_SLUGS.evening);
      assert.deepEqual(row.nextRunAt, at("18:00", "2020-03-11"));
    });

    test("a late user-authored row replays each period, one for each tick", async () => {
      const userId = await insertUser(true);
      const slug = `${ID_PREFIX}authored`;

      const definition = {
        name: "Authored",
        brief: "Do the work.",
        trigger: { kind: "cron" as const, schedule: "0 9 * * *" },
      };

      const [row] = await db()
        .insert(workflows)
        .values({ ...definition, userId, slug, status: "active", nextRunAt: at("09:00") })
        .returning();

      assert.ok(row);

      const [revision] = await db()
        .insert(workflowRevisions)
        .values({
          ...definition,
          userId,
          workflowId: row.id,
          revisionNumber: 1,
          contentHash: "test",
          approvedAt: LONG_AGO,
        })
        .returning();

      assert.ok(revision);
      await db()
        .update(workflows)
        .set({ currentRevisionId: revision.id, publishedRevisionId: revision.id })
        .where(eq(workflows.id, row.id));

      const now = at("10:00", "2020-03-12");
      await tick(now);
      assert.equal((await runsOf(userId, slug)).length, 1);
      await tick(now, now, now);

      const runs = await runsOf(userId, slug);
      assert.deepEqual(
        runs.map((run) => run.trigger),
        [DAY, "2020-03-11", "2020-03-12"].map((day) => ({
          kind: "cron",
          scheduledFor: at("09:00", day).toISOString(),
        })),
      );
      assert.ok(runs.every((run) => run.workflowRevisionId === revision.id));
    });

    test("a new built-in revision waits before its first run", async () => {
      const userId = await seedUser();
      const seededAt = at("06:55");
      await tick(at("06:00"));
      await stampRevisions(userId, seededAt);

      await tick(at("07:00"), new Date(seededAt.getTime() + NEW_REVISION_HOLD_MS - 1000));
      assert.equal(await runCount(userId, "morning"), 0);

      const held = await rowOf(userId, BRIEFING_WORKFLOW_SLUGS.morning);
      assert.deepEqual(held.nextRunAt, at("07:00"), "the held row must stay due");

      assert.equal(NEW_REVISION_HOLD_MS, 10 * 60 * 1000);
      await tick(at("07:05"));
      assert.equal(await runCount(userId, "morning"), 1);
    });

    describe("a late morning briefing", () => {
      test("starts until the evening hour, and not from it, also with the recap off", async () => {
        const recapOff = { [FEATURE_FLAG_KEYS.eveningRecap]: false };
        const early = await seedUser({ preferences: recapOff });
        await tick(at("06:00"), at("17:59"));
        assert.equal(await runCount(early, "morning"), 1);

        const late = await seedUser({ preferences: recapOff });
        await tick(at("06:00"), at("18:00"));
        assert.equal(await runCount(late, "morning"), 0);

        // The next day is not affected.
        await tick(at("07:00", "2020-03-11"));
        assert.equal(await runCount(late, "morning"), 1);
      });

      test("reads the evening hour and the zone of the user", async () => {
        const preferences = { timezone: "Asia/Kolkata", "briefing.evening_hour": 15 };
        const early = await seedUser({ preferences });
        // 14:59 in Kolkata.
        await tick(at("00:00"), at("09:29"));
        assert.equal(await runCount(early, "morning"), 1);

        const late = await seedUser({ preferences });
        await tick(at("00:00"), at("09:30"));
        assert.equal(await runCount(late, "morning"), 0);
      });

      for (const [name, deliveryHour] of [
        ["equal to", 18],
        ["after", 20],
      ] as const) {
        test(`has no evening limit when the morning hour is ${name} the evening hour`, async () => {
          const userId = await seedUser({
            preferences: { "briefing.delivery_hour": deliveryHour, "briefing.evening_hour": 18 },
          });

          await tick(at("06:00"), at(`${deliveryHour}:00`));
          assert.equal(await runCount(userId, "morning"), 1);
        });
      }

      test("does not limit the evening recap, which starts until the end of the day", async () => {
        const userId = await seedUser();
        await tick(at("17:00"), at("23:59"));
        assert.equal(await runCount(userId, "evening"), 1);
      });
    });

    describe("one scheduled briefing for one slot and one day", () => {
      /** Moves the morning hour, and ticks before and at the new instant. */
      async function moveMorningTo(userId: string, hour: number): Promise<void> {
        await setPreference(userId, "briefing.delivery_hour", hour);
        const clock = (h: number, minute: string) => at(`${String(h).padStart(2, "0")}:${minute}`);
        await tick(clock(hour - 1, "30"), clock(hour, "00"));

        const row = await rowOf(userId, BRIEFING_WORKFLOW_SLUGS.morning);
        assert.deepEqual(
          row.lastScheduledAt,
          clock(hour, "00"),
          "the moved instant must be claimed",
        );
      }

      test("a queued run, which has no briefings row, blocks a second run", async () => {
        const userId = await seedUser();
        await tick(at("06:00"), at("07:00"));
        await moveMorningTo(userId, 9);
        await moveMorningTo(userId, 11);
        assert.equal(await runCount(userId, "morning"), 1);
      });

      for (const status of ["gathering", "composed", "failed"] as const) {
        test(`a live run with a ${status} row blocks a second run`, async () => {
          const userId = await seedUser();
          await tick(at("06:00"), at("07:00"));
          await putBriefing(userId, status);
          await moveMorningTo(userId, 9);
          assert.equal(await runCount(userId, "morning"), 1);
        });
      }

      test("a queued run of the retired one-row briefing blocks only its own slot", async () => {
        const userId = await seedUser();
        await db()
          .insert(agentRuns)
          .values({
            userId,
            workflowSlug: "daily-briefing",
            currentStep: "gather",
            state: { slot: "morning", briefingDate: DAY },
          });

        await tick(at("06:00"), at("07:00"), at("18:00"));
        assert.equal(await runCount(userId, "morning"), 0);
        assert.equal(await runCount(userId, "evening"), 1);
      });

      for (const status of ["failed", "composed"] as const) {
        test(`an ended run with a ${status} row owes a mail, so a later instant starts one run`, async () => {
          const userId = await seedUser();
          await tick(at("06:00"), at("07:00"));
          await putBriefing(userId, status);
          await endRuns(userId, "failed");
          await moveMorningTo(userId, 9);
          await moveMorningTo(userId, 10);
          assert.equal(await runCount(userId, "morning"), 2);
        });
      }

      for (const status of ["sent", "suppressed"] as const) {
        test(`a ${status} row blocks each later instant of the day`, async () => {
          const userId = await seedUser();
          await tick(at("06:00"), at("07:00"));
          await putBriefing(userId, status);
          await endRuns(userId, "completed");

          await moveMorningTo(userId, 9);
          await moveMorningTo(userId, 11);

          // Off and on again, before a new instant.
          await setPreference(userId, FEATURE_FLAG_KEYS.morningBriefing, false);
          await tick(at("11:10"));
          await setPreference(userId, FEATURE_FLAG_KEYS.morningBriefing, true);
          await moveMorningTo(userId, 13);

          // In Honolulu the same local day has its 07:00 again, at 17:00 UTC.
          await setPreference(userId, "briefing.delivery_hour", 7);
          await setPreference(userId, "timezone", "Pacific/Honolulu");
          await tick(at("16:00"), at("17:00"));
          const row = await rowOf(userId, BRIEFING_WORKFLOW_SLUGS.morning);
          assert.deepEqual(row.lastScheduledAt, at("17:00"));

          assert.equal(await runCount(userId, "morning"), 1);
        });
      }
    });

    test("memory extraction starts one run a day, also after an upgrade from a paused row", async () => {
      const userId = await insertUser(true);

      // The public row, as the previous version left it.
      const [old] = await db()
        .insert(workflows)
        .values({
          userId,
          slug: MEMORY_SLUG,
          name: "Memory extraction",
          trigger: { kind: "cron", schedule: "0 3 * * *" },
          status: "paused",
          isBuiltin: true,
        })
        .returning({ id: workflows.id });

      await seedBuiltinWorkflowsForUser(userId);
      await stampRevisions(userId, LONG_AGO);
      await tick(at("02:00"), at("03:00"), at("03:01"), at("23:59"));

      const row = await rowOf(userId, MEMORY_SLUG);
      assert.equal(row.id, old?.id);
      assert.deepEqual(row.nextRunAt, at("03:00", "2020-03-11"));
      const runs = await runsOf(userId, MEMORY_SLUG);
      assert.deepEqual(
        runs.map((run) => run.trigger),
        [{ kind: "cron", scheduledFor: at("03:00").toISOString() }],
      );
      assert.equal(runs[0]?.workflowRevisionId, row.publishedRevisionId);
    });

    test("the tick makes a paused memory extraction row active", async () => {
      const userId = await seedUser();
      // The previous server can still write to the row during a deploy.
      await db()
        .update(workflows)
        .set({ status: "paused", nextRunAt: null })
        .where(and(eq(workflows.userId, userId), eq(workflows.slug, MEMORY_SLUG)));

      await tick(at("02:00"), at("03:00"));

      assert.equal((await rowOf(userId, MEMORY_SLUG)).status, "active");
      assert.equal((await runsOf(userId, MEMORY_SLUG)).length, 1);
    });
  },
);
