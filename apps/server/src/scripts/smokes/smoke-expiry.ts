/**
 * Smoke test for approval expiry on real Postgres and Redis, with a stub tool.
 * It backdates `expires_at` and calls `stagedAction(...).expire()` directly instead of waiting 24h
 * for the job.
 * Covers: staging sets `expires_at` and queues a job; the deferred gate no-ops expiry before
 * `expires_at`; expiry wakes the run and a re-dispatch returns 'auto-expired' without executing;
 * a human decision wins; `removeApprovalExpiryJob` cancels the timer.
 * The smoke user has no real Google credential, so it stubs `sheets` connection health as active.
 * Run it with no `pnpm dev` running. A live worker can expire the row or lease the run first,
 * so the smoke checks for one and stops.
 *
 *   $ pnpm --filter server tsx --env-file=.env src/scripts/smokes/smoke-expiry.ts
 */

import {
  approvalExpiryQueue,
  approvalNotificationQueue,
  removeApprovalExpiryJob,
  removeApprovalNotificationJob,
} from "@alfred/assistant/tool-runtime";

import { settings } from "@alfred/assistant/settings";
import { dispatchToolCall } from "@alfred/assistant/tool-runtime/dispatch";
import { stubIntegrationHealthForTests } from "@alfred/assistant/tool-runtime/test-support";
import { agentQueue, stagedAction } from "@alfred/assistant/execution";
import { clearToolRegistryForTests, liveTool, registerTools } from "@alfred/assistant/tool-runtime";
import { warmPool } from "@alfred/db";
import {
  bustPolicyCache,
  ensureDefaultActionPolicyForUser,
} from "@alfred/assistant/action-policies";
import { APPROVAL_EXPIRY_MS, type IanaTimezone } from "@alfred/contracts";
import { db } from "@alfred/db";
import {
  actionStagings,
  agentRuns,
  user as userTable,
  userActionPolicies,
} from "@alfred/db/schemas";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { closeScriptResources } from "../script-runtime";

/** A fresh run's first step: fence generation 0 and executor attempt 0, the Postgres defaults. */
const FIRST_STEP = { fence: { generation: 0 }, attempt: 0 } as const;

const SMOKE_USER_EMAIL = "smoke-expiry@alfred.local";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`[smoke-expiry] ${message}`);
}

/** Stop before any write if a dev server's workers can expire the row or lease the run first. */
async function assertNoLiveWorkers(): Promise<void> {
  for (const queue of [
    approvalExpiryQueue.inspect(),
    approvalNotificationQueue.inspect(),
    agentQueue.inspect(),
  ]) {
    const workers = await queue.getWorkers();

    if (workers.length > 0) {
      throw new Error(
        `[smoke-expiry] a live worker is attached to '${queue.name}'. Stop pnpm dev and run again.`,
      );
    }
  }
}

/**
 * Delete the smoke user and the jobs of each staging it owns. Keyed on the email, so it also
 * sweeps the leftovers of an earlier run that failed or was killed. The jobs go first, because
 * their ids come from the staging rows; the user delete cascades to runs and stagings.
 */
async function cleanupSmokeUser(): Promise<void> {
  const users = await db()
    .select({ id: userTable.id })
    .from(userTable)
    .where(eq(userTable.email, SMOKE_USER_EMAIL));

  for (const { id: userId } of users) {
    const stagings = await db()
      .select({ id: actionStagings.id })
      .from(actionStagings)
      .where(eq(actionStagings.userId, userId));

    for (const { id } of stagings) {
      await removeApprovalExpiryJob(id);
      await removeApprovalNotificationJob(id);
    }

    await db().delete(userTable).where(eq(userTable.id, userId));
  }
}

async function findOrCreateSmokeUser(): Promise<string> {
  const existing = await db().select().from(userTable).where(eq(userTable.email, SMOKE_USER_EMAIL));

  if (existing[0]) return existing[0].id;

  const inserted = await db()
    .insert(userTable)
    .values({ name: "Expiry Smoke", email: SMOKE_USER_EMAIL, emailVerified: true })
    .returning({ id: userTable.id });

  if (!inserted[0]) throw new Error("failed to insert smoke user");

  return inserted[0].id;
}

async function createSmokeRun(userId: string, label: string): Promise<string> {
  const inserted = await db()
    .insert(agentRuns)
    .values({
      userId,
      workflowSlug: "smoke-expiry",
      currentStep: label,
      status: "running",
      trigger: { kind: "manual" },
    })
    .returning({ id: agentRuns.id });

  if (!inserted[0]) throw new Error("failed to insert smoke run");

  return inserted[0].id;
}

async function setGated(userId: string): Promise<void> {
  await db()
    .update(userActionPolicies)
    .set({ integrationRules: { system: { mode: "autonomy" }, sheets: { mode: "gated" } } })
    .where(eq(userActionPolicies.userId, userId));
  bustPolicyCache(userId);
}

/** Park the run on the HIL wake, as the executor does on interrupt. */
async function parkRunOnApproval(runId: string, stagingId: string): Promise<void> {
  await db()
    .update(agentRuns)
    .set({
      status: "waiting",
      wakeCondition: {
        kind: "hil",
        approvalId: stagingId,
        approvalKind: "action_staging",
        prompt: "Approve integrations.sheets.appendValues",
      },
    })
    .where(eq(agentRuns.id, runId));
}

/** Move `expires_at` into the past, as if the 24h window ran out. */
async function backdateExpiry(stagingId: string): Promise<void> {
  await db()
    .update(actionStagings)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(actionStagings.id, stagingId));
}

const appendValuesInput = z
  .object({
    spreadsheetId: z.string().min(1).max(200),
    range: z.string().min(1).max(200),
    values: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))).min(1),
  })
  .strict();

const APPEND_INPUT = { spreadsheetId: "sheet_1", range: "Sheet1!A1", values: [["yash"]] };

async function stageGatedAppend(
  userId: string,
  runId: string,
  toolCallId: string,
  timezone: IanaTimezone,
): Promise<string> {
  const staged = await dispatchToolCall({
    runId,
    stepId: "turn-1",
    toolCallId,
    toolName: "integrations.sheets.appendValues",
    activeTools: ["integrations.sheets.appendValues"],
    input: APPEND_INPUT,
    userId,
    timezone,
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    ...FIRST_STEP,
  });

  assert(
    staged.kind === "staged",
    `expected 'staged', got '${staged.kind}': ${"result" in staged && "message" in staged.result ? staged.result.message : "no message"}`,
  );

  return staged.stagingId;
}

async function main(): Promise<void> {
  await warmPool();
  clearToolRegistryForTests();

  let appendExec = 0;
  // Read the counter through a call: the tool's execute closure bumps it, and a direct
  // `appendExec === 0` read stays narrowed to the literal after the first assert.
  const appendExecCount = (): number => appendExec;
  registerTools([
    liveTool({
      integration: "sheets",
      name: "integrations.sheets.appendValues",
      riskTier: "high",
      replay: "unsafe",
      lifetime: "thread",
      description: "Smoke-test Sheets append tool.",
      inputSchema: appendValuesInput,
      execute: async (input) => {
        appendExec += 1;

        return { appendedCells: input.values.flat().length };
      },
    }),
  ]);

  const userId = await findOrCreateSmokeUser();
  const timezone = await settings({ userId }).timezone();
  await ensureDefaultActionPolicyForUser(userId);
  await setGated(userId);

  const queue = approvalExpiryQueue;

  // 1. Staging sets expires_at + queues an expiry job
  const runId1 = await createSmokeRun(userId, "expire-turn");
  const stagedId = await stageGatedAppend(userId, runId1, "tc_expire_1", timezone);

  const stagedRow = (
    await db().select().from(actionStagings).where(eq(actionStagings.id, stagedId))
  )[0];

  assert(
    stagedRow?.status === "pending",
    `staged row expected 'pending', got '${stagedRow?.status}'`,
  );
  assert(stagedRow.expiresAt instanceof Date, "staged gated row must carry expires_at");
  const expiresInMs = stagedRow.expiresAt.getTime() - Date.now();
  assert(
    Math.abs(expiresInMs - APPROVAL_EXPIRY_MS) < 5 * 60_000,
    `expires_at should be ≈ now + APPROVAL_EXPIRY_MS, off by ${expiresInMs - APPROVAL_EXPIRY_MS}ms`,
  );
  const queuedJob = await queue.getJob("approval.expire", { stagingId: stagedId });
  assert(queuedJob, "dispatcher must enqueue a staging-expire job for a gated row");
  console.log("[smoke-expiry] 1. staging: expires_at set, expiry job queued ✓");

  // 2. expire on a parked, pending row
  await parkRunOnApproval(runId1, stagedId);

  const early = await stagedAction({ userId, stagingId: stagedId }).expire();
  assert(
    early.kind === "deferred",
    `expire before expires_at expected 'deferred', got ${JSON.stringify(early)}`,
  );

  const deferredRow = (
    await db().select().from(actionStagings).where(eq(actionStagings.id, stagedId))
  )[0];

  assert(
    deferredRow?.status === "pending" && deferredRow.rowVersion === stagedRow.rowVersion,
    `deferred row expected 'pending' at row_version ${stagedRow.rowVersion}, got '${deferredRow?.status}' at ${deferredRow?.rowVersion}`,
  );

  const parkedRun = (await db().select().from(agentRuns).where(eq(agentRuns.id, runId1)))[0];
  assert(
    parkedRun?.status === "waiting" && parkedRun.wakeCondition !== null,
    `deferred run expected 'waiting' with its wake, got '${parkedRun?.status}'`,
  );
  assert(appendExecCount() === 0, "deferred expiry must not execute the tool");
  console.log("[smoke-expiry] 2. deferred: expiry before expires_at is a no-op ✓");

  await backdateExpiry(stagedId);
  const expired = await stagedAction({ userId, stagingId: stagedId }).expire();
  assert(expired.kind === "expired", `expire expected 'expired', got ${JSON.stringify(expired)}`);
  assert(appendExecCount() === 0, "expiry must not execute the tool");

  const expiredRow = (
    await db().select().from(actionStagings).where(eq(actionStagings.id, stagedId))
  )[0];

  assert(expiredRow?.status === "expired", `row expected 'expired', got '${expiredRow?.status}'`);
  assert(
    expiredRow.rejectReason === "auto-expired",
    "expired row must record reason 'auto-expired'",
  );
  assert(expiredRow.decidedAt != null, "expired row must carry decided_at");
  assert(
    expiredRow.rowVersion === stagedRow.rowVersion + 1,
    `expired row must bump row_version (${stagedRow.rowVersion} → ${expiredRow.rowVersion})`,
  );

  const wokenRun = (await db().select().from(agentRuns).where(eq(agentRuns.id, runId1)))[0];
  assert(
    wokenRun?.status === "runnable",
    `run expected 'runnable' after wake, got '${wokenRun?.status}'`,
  );
  assert(wokenRun.wakeCondition === null, "woken run must clear its wake_condition");
  console.log("[smoke-expiry] 2. expired: row=expired/auto-expired, run woken ✓");

  // The resumed executor sees an auto-expired rejection, and the tool does not run.
  const reDispatched = await dispatchToolCall({
    runId: runId1,
    stepId: "turn-1",
    toolCallId: "tc_expire_1",
    toolName: "integrations.sheets.appendValues",
    activeTools: ["integrations.sheets.appendValues"],
    input: APPEND_INPUT,
    userId,
    timezone,
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    ...FIRST_STEP,
  });

  assert(
    reDispatched.kind === "rejected",
    `re-dispatch of expired row expected 'rejected', got '${reDispatched.kind}'`,
  );
  assert(
    reDispatched.result.reason === "auto-expired",
    "re-dispatch must synthesize reason='auto-expired'",
  );
  assert(appendExecCount() === 0, "re-dispatch of expired row must not execute the tool");
  console.log("[smoke-expiry] 2. re-dispatch: synthesized auto-expired rejection, tool not run ✓");

  const expiredAgain = await stagedAction({ userId, stagingId: stagedId }).expire();
  assert(
    expiredAgain.kind === "refused" &&
      expiredAgain.reason.refusal === "already_decided" &&
      expiredAgain.reason.status === "expired",
    `second expire expected already_decided/expired, got ${JSON.stringify(expiredAgain)}`,
  );
  console.log("[smoke-expiry] 2. idempotent: second expire is a no-op ✓");

  // 3. Human decision wins over expiry
  const runId2 = await createSmokeRun(userId, "decided-turn");
  const decidedId = await stageGatedAppend(userId, runId2, "tc_expire_2", timezone);
  await db()
    .update(actionStagings)
    .set({ status: "approved", decidedAt: new Date() })
    .where(eq(actionStagings.id, decidedId));

  const skipped = await stagedAction({ userId, stagingId: decidedId }).expire();
  assert(
    skipped.kind === "refused" &&
      skipped.reason.refusal === "already_decided" &&
      skipped.reason.status === "approved",
    `expire on approved row expected already_decided/approved, got ${JSON.stringify(skipped)}`,
  );

  const stillApproved = (
    await db().select().from(actionStagings).where(eq(actionStagings.id, decidedId))
  )[0];

  assert(stillApproved?.status === "approved", "human-approved row must remain 'approved'");
  console.log("[smoke-expiry] 3. decided row: expiry no-ops, approval preserved ✓");

  // 4. removeApprovalExpiryJob dequeues the fallback timer
  const runId3 = await createSmokeRun(userId, "cancel-job-turn");
  const cancelId = await stageGatedAppend(userId, runId3, "tc_expire_3", timezone);
  assert(
    await queue.getJob("approval.expire", { stagingId: cancelId }),
    "expiry job should be queued after staging",
  );
  await removeApprovalExpiryJob(cancelId);
  const goneJob = await queue.getJob("approval.expire", { stagingId: cancelId });
  assert(!goneJob, "removeApprovalExpiryJob must dequeue the staging-expire job");
  console.log("[smoke-expiry] 4. removeApprovalExpiryJob: job dequeued ✓");
}

const restoreIntegrationHealth = stubIntegrationHealthForTests(["sheets"]);

try {
  await assertNoLiveWorkers();
  await cleanupSmokeUser();
  await main();
  console.log("[smoke-expiry] PASS");
} catch (err) {
  console.error("[smoke-expiry] FAIL", err);
  process.exitCode = 1;
} finally {
  restoreIntegrationHealth();

  try {
    await cleanupSmokeUser();
    console.log("[smoke-expiry] cleanup ok");
  } catch (err) {
    console.error("[smoke-expiry] cleanup FAILED", err);
    process.exitCode = 1;
  }

  await closeScriptResources(
    agentQueue.close,
    approvalExpiryQueue.close,
    approvalNotificationQueue.close,
  );
}
