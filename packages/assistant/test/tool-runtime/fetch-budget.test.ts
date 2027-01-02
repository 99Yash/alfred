import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { parseIanaTimezone } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { actionStagings, agentRuns, user } from "@alfred/db/schemas";
import { clearToolRegistryForTests, liveTool } from "@alfred/assistant/tool-runtime";
import { claimRunFetch } from "@alfred/assistant/tool-runtime/fetch-budget";
import { inArray } from "drizzle-orm";
import { z } from "zod";

import { dispatchToolCall } from "../../src/tool-runtime/dispatch";
import { registerTool } from "../../src/tool-runtime/internal/registry";
import { dbBackedSkip } from "../support/db-backed";
import { FIRST_STEP } from "../support/first-step";

/** The run budget of `integrations.web.fetch` on real rows: ADR-0136 decision 4 (#1885). */
const SKIP = dbBackedSkip("database+redis");

/** The cap that ADR-0136 records. A new value must change both. */
const FETCH_URL_RUN_CAP = 24;

const createdUserIds: string[] = [];

interface TestRun {
  userId: string;
  runId: string;
  parentRunId: string;
  chatThreadId: string | undefined;
}

async function seedRun(parent?: TestRun, chatThreadId?: string): Promise<TestRun> {
  const userId = parent?.userId ?? `test-fetch-budget-${randomUUID()}`;
  const runId = `run_${randomUUID().slice(0, 12)}`;

  if (!parent) {
    createdUserIds.push(userId);
    await db()
      .insert(user)
      .values({ id: userId, name: "Test User", email: `${userId}@example.test` });
  }

  await db()
    .insert(agentRuns)
    .values({
      id: runId,
      userId,
      workflowSlug: "test-fetch-budget",
      currentStep: "dispatch-tools",
      metadata: parent ? { subAgent: { parentRunId: parent.runId } } : {},
    });

  return { userId, runId, parentRunId: parent?.runId ?? runId, chatThreadId };
}

async function stageFetch(run: TestRun): Promise<string> {
  const id = `ast_${randomUUID()}`;

  await db().insert(actionStagings).values({
    id,
    userId: run.userId,
    runId: run.runId,
    stepId: "dispatch-tools",
    toolCallId: id,
    toolName: "integrations.web.fetch",
    integration: "system",
    riskTier: "no_risk",
    proposedInput: {},
    proposedInputHash: id,
    requiresApproval: false,
    status: "approved",
    effectKey: id,
    attemptKey: id,
    requestHash: id,
  });

  return id;
}

/** One new fetch call of `run`: its result is `ok`, or the reason of the refusal. */
async function claim(run: TestRun, url: string): Promise<string> {
  const result = await claimRunFetch({ ...run, stagingId: await stageFetch(run), url });

  return result.ok ? "ok" : result.reason;
}

const pages = (count: number) =>
  Array.from({ length: count }, () => `https://example.test/${randomUUID()}`);

const count = (results: readonly string[], value: string) =>
  results.filter((result) => result === value).length;

describe("the page budget of a run (DB-backed)", { skip: SKIP }, () => {
  before(() => clearToolRegistryForTests());

  after(async () => {
    clearToolRegistryForTests();

    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeRedis();
    await closeConnections();
  });

  test("parallel reads of one page admit one", async () => {
    const run = await seedRun();

    const results = await Promise.all(
      Array.from({ length: 6 }, () => claim(run, "https://example.test/page")),
    );

    assert.equal(count(results, "ok"), 1);
    assert.equal(count(results, "repeat_fetch"), 5);
  });

  test("parallel reads of different pages stop at the cap", async () => {
    const run = await seedRun();
    const results = await Promise.all(pages(FETCH_URL_RUN_CAP + 4).map((url) => claim(run, url)));

    assert.equal(count(results, "ok"), FETCH_URL_RUN_CAP);
    assert.equal(count(results, "run_fetch_cap"), 4);
  });

  test("a rerun of one call takes no second slot", async () => {
    const run = await seedRun();
    const call = { ...run, stagingId: await stageFetch(run), url: "https://example.test/again" };

    assert.deepEqual(await claimRunFetch(call), { ok: true });
    assert.deepEqual(await claimRunFetch(call), { ok: true });

    const rest = await Promise.all(pages(FETCH_URL_RUN_CAP).map((url) => claim(run, url)));

    assert.equal(count(rest, "ok"), FETCH_URL_RUN_CAP - 1);
  });

  test("a workflow run shares its cap with its sub-agents, and with no other run", async () => {
    const parent = await seedRun();
    const child = await seedRun(parent);
    const sibling = await seedRun(parent);
    const [shared = "", ...rest] = pages(FETCH_URL_RUN_CAP - 1);

    assert.equal(await claim(parent, shared), "ok");
    // The child cannot see the parent's page, so the page is not a repeat for it.
    assert.equal(await claim(child, shared), "ok");

    for (const url of rest) assert.equal(await claim(child, url), "ok");

    assert.equal(await claim(sibling, "https://example.test/over"), "run_fetch_cap");
    assert.equal(await claim(parent, "https://example.test/over"), "run_fetch_cap");
    assert.equal(await claim(await seedRun(), "https://example.test/over"), "ok");
  });

  test("a sub-agent of a chat turn has its own cap", async () => {
    const turn = await seedRun(undefined, "thread_1");
    const child = await seedRun(turn, "thread_1");
    const results = await Promise.all(pages(FETCH_URL_RUN_CAP + 1).map((url) => claim(child, url)));

    assert.equal(count(results, "run_fetch_cap"), 1);
    assert.equal(await claim(turn, "https://example.test/turn"), "ok");
  });

  test("a direct call and the nested read of a script share one count", async () => {
    const run = await seedRun();
    const url = "https://example.test/direct";

    registerTool(
      liveTool({
        integration: "system",
        name: "integrations.web.fetch",
        riskTier: "no_risk",
        replay: "safe",
        lifetime: "thread",
        codeModeRead: "ordinary",
        description: "test fetch: claims a slot and sends no request",
        inputSchema: z.object({ url: z.string() }).strict(),
        execute: async (input, ctx) => {
          assert.ok(ctx.stagingId, "dispatch stages each fetch");

          return claimRunFetch({
            userId: ctx.userId,
            runId: ctx.runId,
            parentRunId: ctx.scratchpadRunId,
            chatThreadId: ctx.approvalThreadId,
            stagingId: ctx.stagingId,
            url: input.url,
          });
        },
        readEvidence: () => ({ refs: [] }),
      }),
    );
    registerTool(
      liveTool({
        integration: "system",
        name: "system.code_run",
        riskTier: "no_risk",
        replay: "safe",
        lifetime: "thread",
        description: "test script: one nested read of the same page",
        inputSchema: z.object({}).strict(),
        execute: async (_input, ctx) => {
          const read = await ctx.hostRead?.({
            toolName: "integrations.web.fetch",
            input: { url },
            requestIndex: 1,
            scriptSignal: new AbortController().signal,
          });

          return { nested: read?.kind === "executed" ? read.value : read?.kind };
        },
      }),
    );

    const dispatch = (
      toolName: "integrations.web.fetch" | "system.code_run",
      input: { url?: string },
    ) =>
      dispatchToolCall({
        runId: run.runId,
        userId: run.userId,
        stepId: "dispatch-tools",
        toolCallId: `tc_${randomUUID().slice(0, 8)}`,
        toolName,
        activeTools: [toolName],
        input,
        timezone: parseIanaTimezone("UTC"),
        caller: "boss",
        runContext: { caller: "boss", interaction: "background" },
        ...FIRST_STEP,
      });

    const direct = await dispatch("integrations.web.fetch", { url });
    const script = await dispatch("system.code_run", {});

    assert.equal(direct.kind, "executed");
    assert.deepEqual(direct.toolResult, { ok: true });
    assert.equal(script.kind, "executed");
    assert.match(JSON.stringify(script.toolResult), /"reason":"repeat_fetch"/);
  });
});
