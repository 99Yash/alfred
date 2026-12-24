import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { BRIEFING_WORKFLOW_SLUGS, FEATURE_FLAG_KEYS, type BriefingSlot } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { agentRuns, user, workflows } from "@alfred/db/schemas";
import { eq, inArray, like } from "drizzle-orm";

import { listWorkflowRunHistory, seedBuiltinWorkflowsForUser } from "@alfred/assistant/automation";
import {
  eveningRecapWorkflow,
  legacyDailyBriefingWorkflow,
  morningBriefingWorkflow,
} from "@alfred/assistant/briefings";
import { _resetRegistryForTests, registerRecipe } from "@alfred/assistant/execution/registry";
import { buildMemoryExtractionWorkflow } from "@alfred/assistant/knowledge";
import { settings } from "@alfred/assistant/settings";
import { gmailSenderAdapter } from "@alfred/assistant/triage";
import { dbBackedSkip } from "../support/db-backed";

/** What the boot seeder does with the rows that the previous version left (workflows.md §3, §4). */
const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-builtin-upgrade-";

const LEGACY_SLUG = "daily-briefing";

const MEMORY_SLUG = "memory-extraction";

const createdUserIds: string[] = [];

async function seedUserWithOldRow(slug: string, status: "active" | "paused"): Promise<string> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Upgrade User", email: `${userId}@example.test` });
  await db()
    .insert(workflows)
    .values({
      userId,
      slug,
      name: slug,
      trigger: { kind: "cron", schedule: "0 * * * *" },
      status,
      isBuiltin: true,
    });

  return userId;
}

async function rowsBySlug(userId: string) {
  const rows = await db().select().from(workflows).where(eq(workflows.userId, userId));

  return new Map(rows.map((row) => [row.slug, row]));
}

async function insertRun(
  userId: string,
  workflowSlug: string,
  state: { slot?: BriefingSlot },
): Promise<string> {
  const [run] = await db()
    .insert(agentRuns)
    .values({ userId, workflowSlug, currentStep: "gather", status: "completed", state })
    .returning({ id: agentRuns.id });

  assert.ok(run);

  return run.id;
}

async function historyIds(userId: string, workflowId: string | undefined): Promise<string[]> {
  assert.ok(workflowId);
  const history = await listWorkflowRunHistory({ userId, workflowId });
  assert.ok(history);

  return history.items.map((item) => item.id).toSorted();
}

describe("the upgrade of the built-in rows (DB-backed)", { skip: SKIP }, () => {
  before(async () => {
    _resetRegistryForTests();
    registerRecipe(morningBriefingWorkflow);
    registerRecipe(eveningRecapWorkflow);
    registerRecipe(legacyDailyBriefingWorkflow);
    registerRecipe(buildMemoryExtractionWorkflow(gmailSenderAdapter));
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
  });

  after(async () => {
    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    _resetRegistryForTests();
    await closeRedis();
    await closeConnections();
  });

  test("a paused daily-briefing row turns both briefings off, one time", async () => {
    const userId = await seedUserWithOldRow(LEGACY_SLUG, "paused");
    await seedBuiltinWorkflowsForUser(userId);

    const flags = await settings({ userId }).flags();
    assert.equal(flags.morningBriefing, false);
    assert.equal(flags.eveningRecap, false);

    const rows = await rowsBySlug(userId);
    assert.equal(rows.get(LEGACY_SLUG)?.status, "archived");
    assert.equal(rows.get(BRIEFING_WORKFLOW_SLUGS.morning)?.status, "paused");
    assert.equal(rows.get(BRIEFING_WORKFLOW_SLUGS.evening)?.status, "paused");

    // The user turns one on. The next boot must not turn it off again.
    await settings({ userId }).set(FEATURE_FLAG_KEYS.morningBriefing, true);
    await seedBuiltinWorkflowsForUser(userId);
    const later = await rowsBySlug(userId);
    assert.equal(later.get(BRIEFING_WORKFLOW_SLUGS.morning)?.status, "active");
    assert.equal(later.get(BRIEFING_WORKFLOW_SLUGS.evening)?.status, "paused");
  });

  test("an active daily-briefing row leaves both briefings on", async () => {
    const userId = await seedUserWithOldRow(LEGACY_SLUG, "active");
    await seedBuiltinWorkflowsForUser(userId);

    const rows = await rowsBySlug(userId);
    assert.equal(rows.get(LEGACY_SLUG)?.status, "archived");
    assert.equal(rows.get(BRIEFING_WORKFLOW_SLUGS.morning)?.status, "active");
    assert.equal(rows.get(BRIEFING_WORKFLOW_SLUGS.evening)?.status, "active");
  });

  test("the History of each new row shows the old runs of its slot only", async () => {
    const userId = await seedUserWithOldRow(LEGACY_SLUG, "active");
    await seedBuiltinWorkflowsForUser(userId);
    const rows = await rowsBySlug(userId);

    const oldMorning = await insertRun(userId, LEGACY_SLUG, { slot: "morning" });
    const oldEvening = await insertRun(userId, LEGACY_SLUG, { slot: "evening" });
    const { morning, evening } = BRIEFING_WORKFLOW_SLUGS;
    const newMorning = await insertRun(userId, morning, { slot: "morning" });
    const newEvening = await insertRun(userId, evening, { slot: "evening" });

    assert.deepEqual(
      await historyIds(userId, rows.get(morning)?.id),
      [oldMorning, newMorning].toSorted(),
    );
    assert.deepEqual(
      await historyIds(userId, rows.get(evening)?.id),
      [oldEvening, newEvening].toSorted(),
    );
  });

  test("a user workflow that holds the slug of a built-in moves to a free slug with its runs", async () => {
    const userId = await seedUserWithOldRow(LEGACY_SLUG, "active");
    const slug = BRIEFING_WORKFLOW_SLUGS.evening;

    const own = await db()
      .insert(workflows)
      .values(
        // The first free name is also in use.
        [slug, `${slug}-2`].map((held) => ({
          userId,
          slug: held,
          name: "My own",
          trigger: { kind: "manual" as const },
          rowVersion: 5,
        })),
      )
      .returning({ id: workflows.id });

    const run = await insertRun(userId, slug, {});
    await seedBuiltinWorkflowsForUser(userId);
    // The next boot must not move it again.
    await seedBuiltinWorkflowsForUser(userId);

    const rows = await rowsBySlug(userId);
    const moved = rows.get(`${slug}-3`);
    assert.ok(moved);
    assert.equal(moved.id, own[0]?.id);
    assert.equal(moved.isBuiltin, false);
    assert.equal(rows.get(`${slug}-2`)?.id, own[1]?.id);

    const builtin = rows.get(slug);
    assert.equal(builtin?.isBuiltin, true);
    assert.ok(builtin.rowVersion > 5, "a client must not see a version that it has");

    assert.deepEqual(await historyIds(userId, moved.id), [run]);
    assert.deepEqual(await historyIds(userId, builtin.id), []);
  });

  test("a paused memory extraction row becomes active and keeps its identity and its runs", async () => {
    const userId = await seedUserWithOldRow(MEMORY_SLUG, "paused");
    const before = (await rowsBySlug(userId)).get(MEMORY_SLUG);
    const oldRun = await insertRun(userId, MEMORY_SLUG, {});

    await seedBuiltinWorkflowsForUser(userId);

    const rows = await rowsBySlug(userId);
    const row = rows.get(MEMORY_SLUG);
    assert.ok(row && before);
    assert.equal(row.id, before.id);
    assert.equal(row.status, "active");
    assert.ok(row.nextRunAt, "the row must have its schedule");
    assert.deepEqual([...rows.keys()].toSorted(), [
      BRIEFING_WORKFLOW_SLUGS.evening,
      MEMORY_SLUG,
      BRIEFING_WORKFLOW_SLUGS.morning,
    ]);

    const runs = await db().select().from(agentRuns).where(eq(agentRuns.userId, userId));
    assert.deepEqual(
      runs.map((run) => [run.id, run.workflowSlug]),
      [[oldRun, MEMORY_SLUG]],
    );
    assert.equal(await listWorkflowRunHistory({ userId, workflowId: row.id }), null);
  });
});
