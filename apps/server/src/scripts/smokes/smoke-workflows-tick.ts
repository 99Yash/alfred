/**
 * Smoke test for the cron workflow dispatcher (ADR-0027): a due workflow gets a
 * run with the right `trigger`, `next_run_at` advances, a second tick is a no-op,
 * and two concurrent ticks enqueue once (CAS on `next_run_at`).
 *
 *   $ pnpm --filter server tsx --env-file=.env src/scripts/smokes/smoke-workflows-tick.ts
 */
import {
  dispatchDueCronWorkflows,
  seedBuiltinWorkflowsForUser,
  workflowsWorker,
} from "@alfred/assistant/automation";
import { NEW_REVISION_HOLD_MS } from "@alfred/assistant/automation/tick";
import { agentQueue, registerRecipe } from "@alfred/assistant/execution";
import { db, warmPool } from "@alfred/db";
import { requireRow } from "@alfred/db/helpers";
import { agentRuns, user as userTable, workflows } from "@alfred/db/schemas";
import { and, eq } from "drizzle-orm";
import { echoWithApprovalWorkflow } from "./echo-with-approval";
import { agentRunTriggerSchema, parseIanaTimezone } from "@alfred/contracts";
import { closeScriptResources } from "../script-runtime";

// A registered slug, so `requireWorkflow` resolves. No worker runs the run.
const TEST_SLUG = "echo-with-approval";

/**
 * The smoke seeds its row now, and a new built-in revision waits before its first dispatch, so the
 * clock is ahead. The tick reads only the smoke user, so it starts no workflow of another user.
 */
const tick = (userId: string) =>
  dispatchDueCronWorkflows({
    clock: () => new Date(Date.now() + NEW_REVISION_HOLD_MS + 1000),
    userId,
  });

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error(`[smoke-workflows-tick] assertion failed: ${msg}`);
    process.exitCode = 1;
    throw new Error(msg);
  }
}

async function findOrCreateSmokeUser(): Promise<string> {
  const email = "smoke-workflows-tick@alfred.local";
  const existing = await db().select().from(userTable).where(eq(userTable.email, email));

  if (existing[0]) return existing[0].id;

  const inserted = await db()
    .insert(userTable)
    .values({ name: "WF Tick Smoke", email, emailVerified: true })
    .returning({ id: userTable.id });

  return requireRow(inserted[0], "ensureUser").id;
}

async function cleanupPriorTest(userId: string): Promise<void> {
  // Clear rows from an earlier attempt. agent_runs has no FK to workflows.
  await db()
    .delete(agentRuns)
    .where(and(eq(agentRuns.userId, userId), eq(agentRuns.workflowSlug, TEST_SLUG)));
  await db()
    .delete(workflows)
    .where(and(eq(workflows.userId, userId), eq(workflows.slug, TEST_SLUG)));
}

async function main() {
  await warmPool();
  // So `requireWorkflow` resolves in this process.
  registerRecipe(echoWithApprovalWorkflow);

  const userId = await findOrCreateSmokeUser();
  console.log(`[smoke-workflows-tick] userId=${userId}`);

  await cleanupPriorTest(userId);

  // The dispatcher computes the next run from `scheduledFor`, not from now. A
  // yearly schedule with `scheduledFor` on this year's fire time puts the next
  // run in the next year, so it is never due again during the smoke.
  const fakeSchedule = "0 0 1 1 *";
  const scheduledFor = new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1));

  // A run of a registered module names the seeded revision of its row. The smoke then gives the
  // row a cron trigger, so `workflows.tick` dispatches it.
  await seedBuiltinWorkflowsForUser(userId);

  const insertedWf = await db()
    .update(workflows)
    .set({
      trigger: { kind: "cron", schedule: fakeSchedule, timezone: parseIanaTimezone("UTC") },
      nextRunAt: scheduledFor,
    })
    .where(and(eq(workflows.userId, userId), eq(workflows.slug, TEST_SLUG)))
    .returning({ id: workflows.id, nextRunAt: workflows.nextRunAt });

  const wfRow = requireRow(insertedWf[0], "insert workflow");
  const scheduledForIso = scheduledFor.toISOString();
  console.log(
    `[smoke-workflows-tick] inserted workflow id=${wfRow.id} next_run_at=${scheduledForIso}`,
  );

  // Tick 1.
  const result1 = await tick(userId);
  console.log(`[smoke-workflows-tick] tick 1 result:`, result1);
  assert(result1.enqueued >= 1, `tick 1 should enqueue at least 1; got ${result1.enqueued}`);
  assert(result1.failed === 0, `tick 1 failed=${result1.failed} expected 0`);

  const runs = await db()
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.userId, userId), eq(agentRuns.workflowSlug, TEST_SLUG)));

  const [run] = runs;
  assert(runs.length === 1 && run, `expected exactly 1 run row after tick 1; got ${runs.length}`);
  const trigger = agentRunTriggerSchema.nullable().parse(run.trigger);
  assert(trigger?.kind === "cron", `expected trigger.kind='cron'; got ${JSON.stringify(trigger)}`);
  assert(
    trigger.scheduledFor === scheduledForIso,
    `trigger.scheduledFor=${trigger.scheduledFor} != ${scheduledForIso}`,
  );
  console.log(`[smoke-workflows-tick] run id=${run.id} trigger=${JSON.stringify(trigger)}`);

  const after1 = await db()
    .select({ nextRunAt: workflows.nextRunAt, lastScheduledAt: workflows.lastScheduledAt })
    .from(workflows)
    .where(eq(workflows.id, wfRow.id));

  const [advanced] = after1;
  assert(advanced, `workflow ${wfRow.id} disappeared after tick 1`);
  assert(advanced.nextRunAt, "next_run_at became null after tick 1");
  assert(
    advanced.nextRunAt.getTime() > scheduledFor.getTime(),
    `next_run_at=${advanced.nextRunAt.toISOString()} did not advance past ${scheduledForIso}`,
  );
  assert(
    advanced.lastScheduledAt?.toISOString() === scheduledForIso,
    `last_scheduled_at=${advanced.lastScheduledAt?.toISOString()} != ${scheduledForIso}`,
  );
  console.log(
    `[smoke-workflows-tick] workflow advanced: next_run_at=${advanced.nextRunAt.toISOString()} last_scheduled_at=${advanced.lastScheduledAt.toISOString()}`,
  );

  // Tick 2: next_run_at moved past now, so nothing is due.
  const result2 = await tick(userId);
  console.log(`[smoke-workflows-tick] tick 2 result:`, result2);
  assert(result2.scanned === 0, `tick 2 scanned=${result2.scanned} expected 0`);

  const runs2 = await db()
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.userId, userId), eq(agentRuns.workflowSlug, TEST_SLUG)));

  assert(runs2.length === 1, `tick 2 created an extra run; total=${runs2.length}`);

  // Race: rewind, then dispatch twice at once. The CAS allows one enqueue. The
  // replay stays in this year, so the next run it computes is not due either.
  const replayScheduledFor = new Date(scheduledFor.getTime() + 60_000);
  await db()
    .update(workflows)
    .set({ nextRunAt: replayScheduledFor })
    .where(eq(workflows.id, wfRow.id));

  const [raceA, raceB] = await Promise.all([tick(userId), tick(userId)]);

  console.log(`[smoke-workflows-tick] race A=${JSON.stringify(raceA)} B=${JSON.stringify(raceB)}`);
  const totalEnqueued = raceA.enqueued + raceB.enqueued;
  const totalRaced = raceA.raced + raceB.raced;
  assert(
    totalEnqueued === 1 && totalRaced === 1,
    `expected exactly 1 enqueue + 1 race; got enqueued=${totalEnqueued} raced=${totalRaced}`,
  );
  console.log(`[smoke-workflows-tick] race respected: 1 enqueue + 1 raced`);

  // No queue cleanup: each run uses a new jobId, and old jobs age out.

  console.log("[smoke-workflows-tick] ✅ all assertions passed");
}

try {
  await main();
} catch (err) {
  console.error("[smoke-workflows-tick] failed:", err);
  process.exitCode = 1;
} finally {
  await closeScriptResources(agentQueue.close, workflowsWorker.close);
}
