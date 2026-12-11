import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";

import {
  CONTEXT_SEARCH_DEFAULT_LIMIT,
  getStringPath,
  isRecord,
  parseIanaTimezone,
  type EvidenceCard,
} from "@alfred/contracts";
import { defineTestContextSource } from "@alfred/assistant/context-search/test-support";
import {
  executeToolCallRound,
  registerToolCallRoundAdapter,
  runContextSearch,
  type ProposedToolCall,
  type SystemToolContextSearchRequest,
  type ToolCallRun,
} from "@alfred/assistant/tool-runtime";

import { getTool } from "../../../src/tool-runtime/internal/registry";
import { registerBuiltinTools } from "../../../src/tool-runtime/builtin-tools";
import { toolExecuteContext } from "../../../src/tool-runtime/context";
import { _setToolRuntimeSpanStarterForTests } from "../../../src/tool-runtime/internal/runtime-spans";
import {
  registerSystemToolContextSearch,
  unregisterSystemToolContextSearch,
} from "../../../src/runtime/adapters/system-tool-context-search";
import { executeTool } from "../../support/execute-tool";
import { FIRST_STEP } from "../../support/first-step";
import { registerContextSource } from "../../../src/context-search/registry";

/**
 * `alfred.record.find` end to end over a fake source: tool, seam, `searchContext`,
 * `packEvidenceCards`.
 */

const SOURCE_ID = "test:search-context";

const CONTEXT = {
  runId: "run_1",
  scratchpadRunId: "run_1",
  stepId: "step_1",
  toolCallId: "call_1",
  userId: "user_1",
  timezone: parseIanaTimezone("UTC"),
  caller: "boss" as const,
  runContext: { caller: "boss" as const, interaction: "live_chat" as const },
  activeTools: [],
};

const ROUND_RUN: ToolCallRun = {
  runId: "run_1",
  stepId: "dispatch-tools",
  userId: "user_1",
  timezone: parseIanaTimezone("UTC"),
  workflow: "test-workflow",
  caller: "boss",
  runContext: { caller: "boss", interaction: "live_chat" },
  ...FIRST_STEP,
};

function evidenceCard(snippet: string): EvidenceCard {
  return {
    id: `${SOURCE_ID}:1`,
    source: { id: SOURCE_ID, kind: "internal", displayName: "Test source" },
    mediaKind: "text",
    snippet,
    citations: [{ label: "Test citation", locator: "chunk 1" }],
  };
}

/** The parsed request `tool.execute` forwards to the seam. */
function seamRequest(query: string): SystemToolContextSearchRequest {
  return {
    input: { query, limit: CONTEXT_SEARCH_DEFAULT_LIMIT },
    context: {
      userId: CONTEXT.userId,
      runId: CONTEXT.runId,
      stepId: CONTEXT.stepId,
      toolCallId: CONTEXT.toolCallId,
    },
  };
}

describe("alfred.record.find", () => {
  let disposeSource: (() => void) | undefined;
  let restoreSpanStarter: (() => void) | undefined;

  before(() => {
    registerBuiltinTools();
    registerSystemToolContextSearch();
    restoreSpanStarter = _setToolRuntimeSpanStarterForTests(() => ({ end() {} }));
  });

  after(() => {
    restoreSpanStarter?.();
    unregisterSystemToolContextSearch();
  });

  afterEach(() => {
    disposeSource?.();
    disposeSource = undefined;
  });

  test("registers as a read-only kernel system tool", () => {
    const tool = getTool("alfred.record.find");
    assert.ok(tool, "alfred.record.find must be registered at boot");
    assert.equal(tool.integration, "system");
    assert.equal(tool.riskTier, "no_risk");
    assert.equal(tool.staging, "fast_path");
    assert.equal(tool.availability?.surface, "kernel");
  });

  test("shows the model a bounded envelope derived from the boundary request", () => {
    const tool = getTool("alfred.record.find");
    assert.ok(tool);

    assert.equal(
      tool.modelInputSchema.safeParse({ query: "anything", userId: "user_1" }).success,
      false,
    );
    assert.equal(tool.modelInputSchema.safeParse({}).success, false);
    assert.equal(tool.modelInputSchema.safeParse({ query: "" }).success, false);
    assert.equal(
      tool.modelInputSchema.safeParse({ query: "q", limit: 51 }).success,
      false,
      "the limit must not exceed the boundary cap",
    );

    const parsed = tool.modelInputSchema.safeParse({ query: "  roadmap  " });
    assert.ok(parsed.success);
    // The boundary's trim and default survive the derive.
    assert.deepEqual(parsed.data, { query: "roadmap", limit: 10 });
  });

  test("returns packed evidence text on a representative call", async () => {
    disposeSource = registerContextSource(
      defineTestContextSource(SOURCE_ID, async () => {
        return { evidence: [evidenceCard("The contract clause is section 12.")] };
      }),
    );

    const { output: result } = await runContextSearch(seamRequest("contract clause"));

    assert.equal(result.ok, true);
    assert.equal(result.includedCount, 1);
    assert.equal(result.truncated, false);
    assert.match(result.text, /The contract clause is section 12\./);
    assert.match(result.text, /Test source/);
    assert.match(result.text, /Test citation/);
  });

  test("reports an empty read honestly without failing the call", async () => {
    disposeSource = registerContextSource(
      defineTestContextSource(SOURCE_ID, async () => {
        return { evidence: [] };
      }),
    );

    const { output: result } = await runContextSearch(seamRequest("nothing matches"));

    assert.equal(result.ok, true);
    assert.equal(result.includedCount, 0);
    // The model must learn the read ran and found nothing.
    assert.match(result.text, /no evidence found/);
  });

  test("turns a failing source into an honest note, not a thrown call", async () => {
    disposeSource = registerContextSource(
      defineTestContextSource(SOURCE_ID, async () => {
        throw new Error("provider exploded");
      }),
    );

    const { output: result } = await runContextSearch(seamRequest("anything"));

    assert.equal(result.ok, true);
    assert.match(result.text, /unavailable/);
  });

  test("wraps the packed result for the model through a real tool-call round", async () => {
    disposeSource = registerContextSource(
      defineTestContextSource(SOURCE_ID, async () => {
        return { evidence: [evidenceCard("The contract clause is section 12.")] };
      }),
    );

    const tool = getTool("alfred.record.find");
    assert.ok(tool);

    const unregisterRound = registerToolCallRoundAdapter({
      dispatch: async ({ input }) => ({
        kind: "executed",
        stagingId: null,
        toolResult: await executeTool(tool, input, toolExecuteContext(CONTEXT)),
        effects: {},
        editedByUser: false,
      }),
      dispatchUnlessGated: () => Promise.reject(new Error("no waivable call")),
      forecastApproval: () => Promise.resolve("none"),
      readFullAutonomy: () => Promise.resolve(false),
      executionLane: () => null,
      artifactStreamMode: () => null,
    });

    try {
      const call: ProposedToolCall = {
        toolCallId: "call_1",
        toolName: "alfred.record.find",
        input: { query: "contract clause" },
      };

      const outcome = await executeToolCallRound({
        calls: [call],
        transcript: [],
        activeNames: ["alfred.record.find"],
        run: ROUND_RUN,
      });

      assert.equal(outcome.kind, "completed");

      const [message] = outcome.transcript;
      assert.ok(message && message.role === "tool");

      const content: unknown = message.content;
      assert.ok(Array.isArray(content));
      const part: unknown = content[0];
      assert.ok(isRecord(part));
      assert.equal(part.type, "tool-result");
      assert.equal(part.toolName, "alfred.record.find");

      // The wrapper the chat turn persists.
      assert.ok(isRecord(part.output));
      assert.equal(part.output.type, "json");
      assert.ok(isRecord(part.output.value));
      assert.equal(part.output.value.status, "executed");
      assert.ok(isRecord(part.output.value.result));
      assert.equal(part.output.value.result.ok, true);
      assert.match(
        getStringPath(part.output.value.result, "text") ?? "",
        /The contract clause is section 12\./,
      );
    } finally {
      unregisterRound();
    }
  });
});

// ADR-0130 decision 3: a URL in a result is an integrations.web.fetch source only when the call
// read text from outside Alfred and the model. The bound call carries the rule for its input.
describe("alfred.record.find outsideText", () => {
  before(() => {
    registerBuiltinTools();
  });

  /** The `outsideText` of the bound call. A call that does not bind fails the test. */
  function boundOutsideText(input: Record<string, unknown>): boolean {
    const tool = getTool("alfred.record.find");
    assert.ok(tool, "alfred.record.find must be registered at boot");
    const bound = tool.bind({ query: "roadmap", ...input });
    assert.ok(bound.success, `expected ${JSON.stringify(input)} to bind`);

    return bound.call.outsideText;
  }

  test("a call that names one outside source is outside text", () => {
    assert.equal(boundOutsideText({ source: "documents" }), true);
    assert.equal(boundOutsideText({ source: "drive" }), true);
    assert.equal(boundOutsideText({ source: "object-state" }), true);
  });

  test("a read of all sources, of chat, or of memory is not outside text", () => {
    assert.equal(boundOutsideText({}), false);
    assert.equal(boundOutsideText({ source: "chat" }), false);
    assert.equal(boundOutsideText({ source: "memory" }), false);
  });

  test("a thread search is not outside text", () => {
    assert.equal(boundOutsideText({ source: "chat", thread: "current" }), false);
    assert.equal(boundOutsideText({ source: "chat", thread: "thread_other" }), false);
  });

  test("a thread with an outside source does not bind", () => {
    const tool = getTool("alfred.record.find");
    assert.ok(tool);
    assert.equal(
      tool.bind({ query: "roadmap", source: "documents", thread: "current" }).success,
      false,
    );
  });
});
