/**
 * Smoke test for the tool dispatcher against real Postgres and Redis. Tools are
 * in-process stubs and `sheets` and `contacts` connection health is stubbed as active, so no OAuth
 * account is needed.
 *
 *   $ pnpm --filter server tsx --env-file=.env src/scripts/smokes/smoke-dispatch.ts
 *
 * Covers: autonomy path, gated path with approval and resume, retry suppression
 * after a reject, and idempotent `cancelRun`.
 */

import { settings } from "@alfred/assistant/settings";
import { cancelRun } from "@alfred/assistant/execution";
// No enqueue: this smoke resumes the run itself, through `dispatchToolCall`.
import { signalRun } from "@alfred/assistant/execution/service";

import { getStringPath } from "@alfred/contracts";

import { dispatchToolCall } from "@alfred/assistant/tool-runtime/dispatch";
import { stubIntegrationHealthForTests } from "@alfred/assistant/tool-runtime/test-support";
import { clearToolRegistryForTests, liveTool, registerTools } from "@alfred/assistant/tool-runtime";
import { closeConnections, warmPool } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import {
  bustPolicyCache,
  ensureDefaultActionPolicyForUser,
} from "@alfred/assistant/action-policies";
import { db } from "@alfred/db";
import {
  actionStagings,
  agentRuns,
  user as userTable,
  userActionPolicies,
} from "@alfred/db/schemas";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

/** A fresh run's first step: fence generation 0 and executor attempt 0, the Postgres defaults. */
const FIRST_STEP = { fence: { generation: 0 }, attempt: 0 } as const;

const SMOKE_USER_EMAIL = "smoke-dispatch@alfred.local";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`[smoke-dispatch] ${message}`);
}

async function findOrCreateSmokeUser(): Promise<string> {
  const existing = await db().select().from(userTable).where(eq(userTable.email, SMOKE_USER_EMAIL));

  if (existing[0]) return existing[0].id;

  const inserted = await db()
    .insert(userTable)
    .values({ name: "Dispatch Smoke", email: SMOKE_USER_EMAIL, emailVerified: true })
    .returning({ id: userTable.id });

  if (!inserted[0]) throw new Error("failed to insert smoke user");

  return inserted[0].id;
}

async function createSmokeRun(userId: string, label: string): Promise<string> {
  const inserted = await db()
    .insert(agentRuns)
    .values({
      userId,
      workflowSlug: "smoke-dispatch",
      currentStep: label,
      status: "running",
      trigger: { kind: "manual" },
    })
    .returning({ id: agentRuns.id });

  if (!inserted[0]) throw new Error("failed to insert smoke run");

  return inserted[0].id;
}

async function setIntegrationMode(
  userId: string,
  slug: "sheets" | "contacts",
  mode: "autonomy" | "gated",
): Promise<void> {
  await db()
    .update(userActionPolicies)
    .set({
      integrationRules: { system: { mode: "autonomy" }, [slug]: { mode } },
    })
    .where(eq(userActionPolicies.userId, userId));
  bustPolicyCache(userId);
}

interface Stubs {
  readonly searchExecCount: () => number;
  readonly appendExecCount: () => number;
  registerStubs(): void;
}

function buildStubs(): Stubs {
  let searchExec = 0;
  let appendExec = 0;

  return {
    searchExecCount: () => searchExec,
    appendExecCount: () => appendExec,
    registerStubs() {
      const contactsSearchInput = z
        .object({
          query: z.string().min(1).max(500),
        })
        .strict();

      const sheetsAppendValuesInput = z
        .object({
          spreadsheetId: z.string().min(1).max(200),
          range: z.string().min(1).max(200),
          values: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))).min(1),
        })
        .strict();

      registerTools([
        liveTool({
          integration: "contacts",
          name: "integrations.contacts.search",
          riskTier: "no_risk",
          replay: "safe",
          lifetime: "thread",
          description: "Smoke-test contacts search tool.",
          inputSchema: contactsSearchInput,
          execute: async (input) => {
            searchExec += 1;

            return { contacts: [{ resourceName: "people/smoke-c1", query: input.query }] };
          },
        }),
        liveTool({
          integration: "sheets",
          name: "integrations.sheets.appendValues",
          riskTier: "high",
          replay: "unsafe",
          lifetime: "thread",
          description: "Smoke-test Sheets append tool.",
          inputSchema: sheetsAppendValuesInput,
          execute: async (input) => {
            appendExec += 1;

            return { appendedCells: input.values.flat().length };
          },
        }),
      ]);
    },
  };
}

async function main(): Promise<void> {
  await warmPool();
  clearToolRegistryForTests();
  const stubs = buildStubs();
  stubs.registerStubs();

  const userId = await findOrCreateSmokeUser();
  const timezone = await settings({ userId }).timezone();
  await ensureDefaultActionPolicyForUser(userId);

  // 1. Autonomy path
  await setIntegrationMode(userId, "contacts", "autonomy");
  const runId1 = await createSmokeRun(userId, "autonomy-turn");

  const auto = await dispatchToolCall({
    runId: runId1,
    stepId: "turn-1",
    toolCallId: "tc_search_auto",
    toolName: "integrations.contacts.search",
    activeTools: ["integrations.contacts.search"],
    input: { query: "maya" },
    userId,
    timezone,
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    ...FIRST_STEP,
  });

  assert(auto.kind === "executed", `autonomy expected 'executed', got '${auto.kind}'`);
  assert(
    stubs.searchExecCount() === 1,
    `tool.execute should fire exactly once, got ${stubs.searchExecCount()}`,
  );

  assert(auto.stagingId !== null, "autonomy execution must carry a stagingId");

  const autoRow = (
    await db().select().from(actionStagings).where(eq(actionStagings.id, auto.stagingId))
  )[0];

  assert(autoRow, "autonomy staging row missing");
  assert(
    autoRow.status === "executed",
    `autonomy row expected 'executed', got '${autoRow.status}'`,
  );
  assert(autoRow.requiresApproval === false, "autonomy row should have requires_approval=false");
  assert(autoRow.executeResult !== null, "autonomy row should carry execute_result");
  console.log("[smoke-dispatch] 1. autonomy: row=executed, tool fired once ✓");

  // Same tool_call_id returns the cached result without a second execute.
  const auto2 = await dispatchToolCall({
    runId: runId1,
    stepId: "turn-1",
    toolCallId: "tc_search_auto",
    toolName: "integrations.contacts.search",
    activeTools: ["integrations.contacts.search"],
    input: { query: "maya" },
    userId,
    timezone,
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    ...FIRST_STEP,
  });

  assert(auto2.kind === "executed", "idempotent re-dispatch expected 'executed'");
  assert(
    stubs.searchExecCount() === 1,
    `idempotent re-dispatch should not re-execute, got ${stubs.searchExecCount()}`,
  );
  console.log("[smoke-dispatch] 1. autonomy: idempotent re-dispatch returns cached result ✓");

  const unknownTool = await dispatchToolCall({
    runId: runId1,
    stepId: "turn-1",
    toolCallId: "tc_unknown_tool",
    toolName: "sheets.hallucinated_action",
    activeTools: [],
    input: { q: "in:inbox" },
    userId,
    timezone,
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    ...FIRST_STEP,
  });

  assert(
    unknownTool.kind === "unknown_tool",
    `unknown tool expected 'unknown_tool', got '${unknownTool.kind}'`,
  );

  const unknownRows = await db()
    .select()
    .from(actionStagings)
    .where(and(eq(actionStagings.runId, runId1), eq(actionStagings.toolCallId, "tc_unknown_tool")));

  assert(unknownRows.length === 0, "unknown tool should not write a staging row");
  console.log("[smoke-dispatch] 1. unknown tool: recoverable result, no row ✓");

  // 2. Gated path
  await setIntegrationMode(userId, "sheets", "gated");
  const runId2 = await createSmokeRun(userId, "gated-turn");

  const staged = await dispatchToolCall({
    runId: runId2,
    stepId: "turn-1",
    toolCallId: "tc_draft_gated",
    toolName: "integrations.sheets.appendValues",
    activeTools: ["integrations.sheets.appendValues"],
    input: { spreadsheetId: "sheet_1", range: "Sheet1!A1", values: [["yash"]] },
    userId,
    timezone,
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    ...FIRST_STEP,
  });

  assert(staged.kind === "staged", `gated expected 'staged', got '${staged.kind}'`);
  const stagedId = staged.stagingId;
  assert(staged.wake.approvalId === stagedId, "wake.approvalId must equal stagingId");
  assert(
    staged.wake.approvalKind === "action_staging",
    "wake.approvalKind must be 'action_staging'",
  );
  assert(stubs.appendExecCount() === 0, "gated path must not execute tool before approval");

  const gatedRow = (
    await db().select().from(actionStagings).where(eq(actionStagings.id, stagedId))
  )[0];

  assert(gatedRow?.status === "pending", `gated row expected 'pending', got '${gatedRow?.status}'`);
  assert(gatedRow.requiresApproval === true, "gated row should have requires_approval=true");
  assert(gatedRow.riskTier === "high", "gated row should snapshot risk_tier='high'");
  console.log("[smoke-dispatch] 2. gated: row=pending, wake=action_staging ✓");

  // A switch to autonomy must not run a pending gated row. Only an approval does.
  await setIntegrationMode(userId, "sheets", "autonomy");

  const stillStaged = await dispatchToolCall({
    runId: runId2,
    stepId: "turn-1",
    toolCallId: "tc_draft_gated",
    toolName: "integrations.sheets.appendValues",
    activeTools: ["integrations.sheets.appendValues"],
    input: { spreadsheetId: "sheet_1", range: "Sheet1!A1", values: [["yash"]] },
    userId,
    timezone,
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    ...FIRST_STEP,
  });

  assert(
    stillStaged.kind === "staged",
    `pending row must remain staged after policy flip, got '${stillStaged.kind}'`,
  );
  assert(stubs.appendExecCount() === 0, "policy flip must not trigger execute on pending row");
  console.log("[smoke-dispatch] 2. gated: policy gated→autonomy keeps pending row staged ✓");

  await setIntegrationMode(userId, "sheets", "gated");

  // Park the run by hand, as the executor would, so signalRun has something to wake.
  await db()
    .update(agentRuns)
    .set({
      status: "waiting",
      wakeCondition: {
        kind: "hil",
        approvalId: stagedId,
        approvalKind: "action_staging",
        prompt: "Approve integrations.sheets.appendValues",
      },
    })
    .where(eq(agentRuns.id, runId2));

  // Approve with a direct DB update, not the approvals API.
  await db()
    .update(actionStagings)
    .set({
      status: "approved",
      decidedAt: new Date(),
      rowVersion: gatedRow.rowVersion + 1,
    })
    .where(eq(actionStagings.id, stagedId));

  const woken = await signalRun({
    runId: runId2,
    match: { kind: "hil", approvalId: stagedId, approvalKind: "action_staging" },
  });

  assert(woken === true, "signalRun on a freshly-parked HIL wake must return true");

  // Resume with a different `input`. The dispatcher must run the approved
  // `proposed_input`, or a caller could slip an unapproved payload past the gate.
  const resumed = await dispatchToolCall({
    runId: runId2,
    stepId: "turn-1",
    toolCallId: "tc_draft_gated",
    toolName: "integrations.sheets.appendValues",
    activeTools: ["integrations.sheets.appendValues"],
    input: {
      spreadsheetId: "sheet_evil",
      range: "Sheet9!Z9",
      values: [["should not run"]],
    },
    userId,
    timezone,
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    ...FIRST_STEP,
  });

  assert(resumed.kind === "executed", `resume expected 'executed', got '${resumed.kind}'`);
  assert(
    getStringPath(resumed.toolResult, "appendedCells") === "1",
    "approved resume must execute the STAGED proposed_input, not the caller's new input",
  );
  assert(stubs.appendExecCount() === 1, "approved tool should execute exactly once on resume");

  const resumedRow = (
    await db().select().from(actionStagings).where(eq(actionStagings.id, stagedId))
  )[0];

  assert(
    resumedRow?.status === "executed",
    `resumed row expected 'executed', got '${resumedRow?.status}'`,
  );
  console.log("[smoke-dispatch] 2. gated: approved + signal → executed, tool fired once ✓");

  // 3. Retry-suppression
  const runId3 = await createSmokeRun(userId, "retry-suppression-turn");

  const firstAttempt = await dispatchToolCall({
    runId: runId3,
    stepId: "turn-1",
    toolCallId: "tc_draft_rs_1",
    toolName: "integrations.sheets.appendValues",
    activeTools: ["integrations.sheets.appendValues"],
    input: { spreadsheetId: "sheet_1", range: "Sheet1!B1", values: [["no"]] },
    userId,
    timezone,
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    ...FIRST_STEP,
  });

  assert(firstAttempt.kind === "staged", "retry-suppression setup expects staged on first try");
  const firstAttemptId = firstAttempt.stagingId;

  await db()
    .update(actionStagings)
    .set({
      status: "rejected",
      rejectReason: "wrong recipient",
      decidedAt: new Date(),
    })
    .where(eq(actionStagings.id, firstAttemptId));

  const appendExecBefore = stubs.appendExecCount();

  // Same tool_name and input under a new tool_call_id.
  const reproposed = await dispatchToolCall({
    runId: runId3,
    stepId: "turn-2",
    toolCallId: "tc_draft_rs_2",
    toolName: "integrations.sheets.appendValues",
    activeTools: ["integrations.sheets.appendValues"],
    input: { spreadsheetId: "sheet_1", range: "Sheet1!B1", values: [["no"]] },
    userId,
    timezone,
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    ...FIRST_STEP,
  });

  assert(
    reproposed.kind === "rejected",
    `retry-suppression expected 'rejected', got '${reproposed.kind}'`,
  );
  assert(reproposed.stagingId === null, "retry-suppression must NOT write a new staging row");
  assert(
    stubs.appendExecCount() === appendExecBefore,
    "retry-suppression must not execute the tool",
  );

  const allRsRows = await db()
    .select()
    .from(actionStagings)
    .where(eq(actionStagings.runId, runId3));

  assert(
    allRsRows.length === 1,
    `retry-suppression must keep only the original row, got ${allRsRows.length}`,
  );
  console.log("[smoke-dispatch] 3. retry-suppression: no new row, synthesized rejection ✓");

  // 4. cancelRun idempotency
  const runId4 = await createSmokeRun(userId, "cancel-turn");
  await db()
    .insert(actionStagings)
    .values([
      {
        userId,
        runId: runId4,
        stepId: "turn-1",
        toolCallId: "tc_cancel_1",
        toolName: "integrations.sheets.appendValues",
        integration: "sheets",
        riskTier: "high",
        proposedInput: { spreadsheetId: "sheet_1", range: "Sheet1!C1", values: [["one"]] },
        proposedInputHash: "smoke-cancel-1",
        effectKey: `eff:${runId4}:cancel_1`,
        attemptKey: `eff:${runId4}:cancel_1:1`,
        requestHash: "req_cancel_1",
        requiresApproval: true,
        status: "pending",
      },
      {
        userId,
        runId: runId4,
        stepId: "turn-1",
        toolCallId: "tc_cancel_2",
        toolName: "integrations.sheets.appendValues",
        integration: "sheets",
        riskTier: "high",
        proposedInput: { spreadsheetId: "sheet_1", range: "Sheet1!C2", values: [["two"]] },
        proposedInputHash: "smoke-cancel-2",
        effectKey: `eff:${runId4}:cancel_2`,
        attemptKey: `eff:${runId4}:cancel_2:1`,
        requestHash: "req_cancel_2",
        requiresApproval: true,
        status: "pending",
      },
    ]);
  const first = await cancelRun({ runId: runId4, reason: "smoke" });
  assert(first === "cancelled", `cancelRun first call expected 'cancelled', got '${first}'`);
  const cancelledRow = (await db().select().from(agentRuns).where(eq(agentRuns.id, runId4)))[0];
  assert(cancelledRow?.status === "cancelled", "run row should be 'cancelled'");
  assert(cancelledRow.endedAt != null, "cancelled row should carry ended_at");
  assert(cancelledRow.error?.reason === "smoke", "cancelled row should record the reason");

  const cancelledStagings = await db()
    .select()
    .from(actionStagings)
    .where(eq(actionStagings.runId, runId4));

  assert(
    cancelledStagings.every((row) => row.status === "rejected" && row.rejectReason === "smoke"),
    "cancelRun should reject pending approval staging rows for the run",
  );
  const second = await cancelRun({ runId: runId4, reason: "smoke" });
  assert(
    second === "already_terminal",
    `cancelRun second call expected 'already_terminal', got '${second}'`,
  );
  const missing = await cancelRun({ runId: "run_does_not_exist", reason: "smoke" });
  assert(
    missing === "not_found",
    `cancelRun on missing row expected 'not_found', got '${missing}'`,
  );
  console.log("[smoke-dispatch] 4. cancelRun: idempotent ✓");

  // cleanup
  for (const runId of [runId1, runId2, runId3, runId4]) {
    await db().delete(actionStagings).where(eq(actionStagings.runId, runId));
    await db()
      .delete(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)));
  }

  console.log("[smoke-dispatch] cleanup ok");
}

const restoreIntegrationHealth = stubIntegrationHealthForTests(["sheets", "contacts"]);

try {
  await main();
  console.log("[smoke-dispatch] PASS");
} catch (err) {
  console.error("[smoke-dispatch] FAIL", err);
  process.exitCode = 1;
} finally {
  restoreIntegrationHealth();
  await closeRedis();
  await closeConnections();
}
