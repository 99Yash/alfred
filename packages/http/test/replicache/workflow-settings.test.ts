import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { BRIEFING_WORKFLOW_SLUGS, FEATURE_FLAG_KEYS } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { user, workflows } from "@alfred/db/schemas";
import { SYNC_MODEL } from "@alfred/sync";
import { and, eq, inArray, like } from "drizzle-orm";

import { seedBuiltinWorkflowsForUser } from "@alfred/assistant/automation/seeder";
import { morningBriefingWorkflow } from "@alfred/assistant/briefings";
import { _resetRegistryForTests, registerRecipe } from "@alfred/assistant/execution/registry";
import { buildMemoryExtractionWorkflow } from "@alfred/assistant/knowledge";
import { settings } from "@alfred/assistant/settings";
import { gmailSenderAdapter } from "@alfred/assistant/triage";
import { handlePull } from "../../src/sync/pull";
import { prefSet } from "../../src/sync/write/preferences";
import { dbBackedSkip } from "../support/db-backed";
import { applyServerEnvFixtures } from "../support/server-env";

// `serverEnv()` memoizes, so seed first. The plain form plants no service URL.
applyServerEnvFixtures();

const SKIP = dbBackedSkip("database+redis");

const ID_PREFIX = "test-workflow-settings-";

const MORNING_SLUG = BRIEFING_WORKFLOW_SLUGS.morning;

const MEMORY_SLUG = "memory-extraction";

const createdUserIds: string[] = [];

async function insertUser(): Promise<string> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Settings User", email: `${userId}@example.test` });

  return userId;
}

type Executor = Pick<ReturnType<typeof db>, "select">;

async function morningRow(userId: string, exec: Executor = db()) {
  const [row] = await exec
    .select({ status: workflows.status, nextRunAt: workflows.nextRunAt })
    .from(workflows)
    .where(and(eq(workflows.userId, userId), eq(workflows.slug, MORNING_SLUG)));

  assert.ok(row);

  return { status: row.status, hour: row.nextRunAt?.getUTCHours() ?? null };
}

async function pulledSlugs(userId: string): Promise<string[]> {
  const pull = await handlePull(userId, {
    pullVersion: 1,
    clientGroupID: `${ID_PREFIX}cg-${randomUUID()}`,
    cookie: null,
  });

  assert.ok("cookie" in pull);
  const slugs = [MEMORY_SLUG, `${MEMORY_SLUG}-2`, MORNING_SLUG];

  return slugs.filter((slug) => {
    const key = SYNC_MODEL.workflow.storageKeyForId({ slug });

    return pull.patch.some((op) => op.op === "put" && op.key === key);
  });
}

describe("workflow rows and the settings of the user (DB/Redis-backed)", { skip: SKIP }, () => {
  before(async () => {
    _resetRegistryForTests();
    registerRecipe(morningBriefingWorkflow);
    registerRecipe(buildMemoryExtractionWorkflow(gmailSenderAdapter));
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
  });

  after(async () => {
    if (createdUserIds.length) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    _resetRegistryForTests();
    await closeRedis();
    await closeConnections();
  });

  test("a settings write moves the row in its own transaction", async () => {
    const userId = await insertUser();
    await seedBuiltinWorkflowsForUser(userId);

    // The seed can leave the row due, and a due instant stays for the tick. This one never is.
    await db()
      .update(workflows)
      .set({ nextRunAt: new Date("2099-01-01T07:00:00.000Z") })
      .where(eq(workflows.userId, userId));
    const before = { status: "active", hour: 7 };
    assert.deepEqual(await morningRow(userId), before);

    const rollBack = new Error("roll back");

    await assert.rejects(
      db().transaction(async (tx) => {
        await prefSet(tx, { key: "briefing.delivery_hour", value: 9 }, userId);
        assert.deepEqual(await morningRow(userId, tx), { status: "active", hour: 9 });
        await prefSet(tx, { key: FEATURE_FLAG_KEYS.morningBriefing, value: false }, userId);
        assert.deepEqual(await morningRow(userId, tx), { status: "paused", hour: null });
        // Another connection sees neither write before the commit.
        assert.deepEqual(await morningRow(userId), before);
        throw rollBack;
      }),
      rollBack,
    );

    assert.deepEqual(await morningRow(userId), before);
    assert.equal(await settings({ userId }).get("briefing.delivery_hour"), null);

    await db().transaction((tx) =>
      prefSet(tx, { key: "briefing.delivery_hour", value: 9 }, userId),
    );
    assert.deepEqual(await morningRow(userId), { status: "active", hour: 9 });

    await db().transaction((tx) =>
      prefSet(tx, { key: FEATURE_FLAG_KEYS.morningBriefing, value: false }, userId),
    );
    assert.deepEqual(await morningRow(userId), { status: "paused", hour: null });
  });

  test("the sync never shows the memory extraction row, and shows the briefing row", async () => {
    const userId = await insertUser();
    await seedBuiltinWorkflowsForUser(userId);

    assert.deepEqual(await pulledSlugs(userId), [MORNING_SLUG]);
  });

  test("a row that the user wrote under the slug of a built-in keeps its identity under a new slug", async () => {
    const userId = await insertUser();

    const [own] = await db()
      .insert(workflows)
      .values({ userId, slug: MEMORY_SLUG, name: "My own", trigger: { kind: "manual" } })
      .returning({ id: workflows.id });

    await seedBuiltinWorkflowsForUser(userId);

    const rows = await db()
      .select({ id: workflows.id, slug: workflows.slug, isBuiltin: workflows.isBuiltin })
      .from(workflows)
      .where(eq(workflows.userId, userId));

    const moved = `${MEMORY_SLUG}-2`;
    assert.deepEqual(
      rows.filter((row) => !row.isBuiltin),
      [{ id: own?.id, slug: moved, isBuiltin: false }],
    );
    assert.deepEqual(await pulledSlugs(userId), [moved, MORNING_SLUG]);
  });
});
