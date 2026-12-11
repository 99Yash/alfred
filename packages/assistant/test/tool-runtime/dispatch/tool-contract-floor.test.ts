import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { z } from "zod";
import { parseIanaTimezone } from "@alfred/contracts";

import { dispatchToolCall } from "../../../src/tool-runtime/internal/dispatch";
import { clearToolRegistryForTests, liveTool } from "@alfred/assistant/tool-runtime";
import { FIRST_STEP } from "../../support/first-step";
import { _setDispatchTraceSinksForTests } from "../../../src/tool-runtime/internal/dispatch/pipeline";
import { registerTool } from "../../../src/tool-runtime/internal/registry";

/**
 * The availability evaluator enforces the registration's contract at the dispatch floor,
 * for any tool, before parsing, staging, or execute. Fixtures are `system.*` because those
 * resolve from the registration alone. `passthrough-availability.test.ts` covers credential health.
 */

let restoreTraceSinks: (() => void) | undefined;

beforeEach(() => {
  restoreTraceSinks = _setDispatchTraceSinksForTests({
    rejectionRecorder: () => {},
    toolSpanStarter: () => ({ success: () => {}, error: () => {} }),
  });
});

afterEach(() => {
  restoreTraceSinks?.();
  clearToolRegistryForTests();
});

const baseDispatch = {
  runId: "run_1",
  stepId: "dispatch-tools",
  toolCallId: "tc_1",
  userId: "user_1",
  timezone: parseIanaTimezone("UTC"),
  runContext: { caller: "boss", interaction: "background" } as const,
  ...FIRST_STEP,
};

/** Shaped like the sub-agent join tools (ADR-0073). */
function bossOnlyTool(onExecute: () => void) {
  return liveTool({
    integration: "system",
    name: "alfred.run.agents.spawn",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    description: "test boss-only tool",
    availability: { surface: "kernel", callers: ["boss"] },
    staging: "fast_path",
    inputSchema: z.object({}).loose(),
    execute: async () => {
      onExecute();

      return { ok: true };
    },
  });
}

/** A live-chat-only tool, shaped like `alfred.artifacts.create`. */
function threadOnlyTool(onExecute: () => void) {
  return liveTool({
    integration: "system",
    name: "alfred.artifacts.create",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    description: "test thread-only tool",
    availability: { surface: "kernel", requiresLiveChat: true },
    staging: "fast_path",
    inputSchema: z.object({}).loose(),
    execute: async () => {
      onExecute();

      return { ok: true };
    },
  });
}

describe("the declared tool contract is enforced at the dispatch floor", () => {
  test("`callers` refuses a boss-only tool called by a sub-agent", async () => {
    let executions = 0;
    registerTool(bossOnlyTool(() => executions++));

    const result = await dispatchToolCall({
      ...baseDispatch,
      toolName: "alfred.run.agents.spawn",
      input: {},
      activeTools: ["alfred.run.agents.spawn"],
      caller: { subId: "sub_a" },
      runContext: { caller: "sub_agent", interaction: "background" },
    });

    assert.equal(result.kind, "not_allowed");
    assert.equal(executions, 0);

    assert.match(result.result.message, /boss caller/);
  });

  test("`callers` lets the boss through the same tool", async () => {
    let executions = 0;
    registerTool(bossOnlyTool(() => executions++));

    const result = await dispatchToolCall({
      ...baseDispatch,
      toolName: "alfred.run.agents.spawn",
      input: {},
      activeTools: ["alfred.run.agents.spawn"],
      caller: "boss" as const,
    });

    assert.equal(result.kind, "executed");
    assert.equal(executions, 1);
  });

  test("`requiresLiveChat` refuses a chat-only tool in a background run", async () => {
    let executions = 0;
    registerTool(threadOnlyTool(() => executions++));

    const result = await dispatchToolCall({
      ...baseDispatch,
      toolName: "alfred.artifacts.create",
      input: {},
      activeTools: ["alfred.artifacts.create"],
      caller: "boss" as const,
    });

    assert.equal(result.kind, "not_allowed");
    assert.equal(executions, 0);

    assert.match(result.result.message, /live chat/);
  });

  test("`requiresLiveChat` lets the same tool through inside a live chat", async () => {
    let executions = 0;
    registerTool(threadOnlyTool(() => executions++));

    const result = await dispatchToolCall({
      ...baseDispatch,
      toolName: "alfred.artifacts.create",
      input: {},
      activeTools: ["alfred.artifacts.create"],
      caller: "boss" as const,
      chat: { threadId: "thr_1", messageId: "msg_1" },
      runContext: { caller: "boss", interaction: "live_chat" },
    });

    assert.equal(result.kind, "executed");
    assert.equal(executions, 1);
  });

  test("the refusal lands before input validation, so a bad input still reports the real reason", async () => {
    registerTool(
      liveTool({
        integration: "system",
        name: "alfred.run.scratch.promote",
        riskTier: "no_risk",
        replay: "safe",
        lifetime: "thread",
        description: "test boss-only promote",
        availability: { callers: ["boss"] },
        staging: "fast_path",
        inputSchema: z.object({ fromKey: z.string(), toKey: z.string() }).strict(),
        execute: async () => ({ ok: true }),
      }),
    );

    const result = await dispatchToolCall({
      ...baseDispatch,
      toolName: "alfred.run.scratch.promote",
      // Bad input: the caller gate must win, or the model fixes arguments for a call it cannot
      // make.
      input: { nonsense: true },
      activeTools: ["alfred.run.scratch.promote"],
      caller: { subId: "sub_a" },
      runContext: { caller: "sub_agent", interaction: "background" },
    });

    assert.equal(result.kind, "not_allowed");

    assert.match(result.result.message, /boss caller/);
  });

  test("an unavailable tool is refused even when it is on the active surface", async () => {
    // An inactive bounce can activate a tool with no availability check. Being active is not
    // authorization.
    let executions = 0;
    registerTool(bossOnlyTool(() => executions++));

    const result = await dispatchToolCall({
      ...baseDispatch,
      toolName: "alfred.run.agents.spawn",
      input: {},
      activeTools: ["alfred.run.agents.spawn"],
      caller: { subId: "sub_a" },
      runContext: { caller: "sub_agent", interaction: "background" },
    });

    assert.notEqual(result.kind, "inactive_tool");
    assert.equal(result.kind, "not_allowed");
    assert.equal(executions, 0);
  });

  test("a fast-path result uses the same JSON normalization as a staged result", async () => {
    registerTool(
      liveTool({
        integration: "system",
        name: "alfred.run.scratch.read",
        riskTier: "no_risk",
        replay: "safe",
        lifetime: "thread",
        description: "test JSON normalization on the fast path",
        staging: "fast_path",
        inputSchema: z.object({ key: z.string() }).strict(),
        execute: async () => ({
          at: new Date("2026-08-10T00:00:00.000Z"),
          omitted: undefined,
          items: [undefined, "kept"],
        }),
      }),
    );

    const result = await dispatchToolCall({
      ...baseDispatch,
      toolName: "alfred.run.scratch.read",
      input: { key: "shared.test" },
      activeTools: ["alfred.run.scratch.read"],
      caller: "boss" as const,
    });

    assert.equal(result.kind, "executed");
    assert.deepEqual(result.toolResult, {
      at: "2026-08-10T00:00:00.000Z",
      items: [null, "kept"],
    });
  });
});
