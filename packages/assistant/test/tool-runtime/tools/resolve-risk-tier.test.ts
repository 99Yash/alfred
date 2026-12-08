import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { z } from "zod";
import { parseIanaTimezone, type ToolRiskTier } from "@alfred/contracts";

import { toolExecuteContext } from "@alfred/assistant/tool-runtime/context";
import { itemEvidence, liveTool, type RegisteredTool } from "@alfred/assistant/tool-runtime";
import { asContractViolation } from "../../support/contract-violation";
import type { BoundToolCall } from "../../../src/tool-runtime/internal/registry";

/**
 * The registry half of `resolveRiskTier`. `test/mcp/risk.test.ts` covers the resolver.
 * `bind` parses input through `inputSchema`, so the resolver sees the validated shape.
 * `mcp.call` is only a valid name. The coercing schema makes the parse visible.
 */
function bound(tool: RegisteredTool, input: unknown): BoundToolCall {
  const binding = tool.bind(input);
  assert.ok(binding.success, "the fixture input must parse");

  return binding.call;
}

describe("liveTool resolveRiskTier wiring", () => {
  const ctx = toolExecuteContext({
    runId: "run_1",
    scratchpadRunId: "run_1",
    stepId: "step_1",
    toolCallId: "call_1",
    userId: "user_1",
    timezone: parseIanaTimezone("UTC"),
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    activeTools: [],
  });

  test("preserves the static riskTier as the floor on the registry entry", () => {
    const tool = liveTool({
      integration: "mcp",
      name: "mcp.call",
      riskTier: "high",
      replay: "safe",
      lifetime: "thread",
      resolveDescriptorConfirmed: async () => true,
      description: "t",
      inputSchema: z.object({ n: z.coerce.number() }),
      resolveRiskTier: async () => "low",
      execute: async () => ({ ok: true }),
      readEvidence: () => itemEvidence([]),
    });

    assert.equal(tool.riskTier, "high");
  });

  test("a tool without the hook does not resolve its tier from input (static fallback)", () => {
    const tool = liveTool({
      integration: "mcp",
      name: "mcp.call",
      riskTier: "high",
      replay: "safe",
      lifetime: "thread",
      resolveDescriptorConfirmed: async () => true,
      description: "t",
      inputSchema: z.object({ n: z.coerce.number() }),
      execute: async () => ({ ok: true }),
      readEvidence: () => itemEvidence([]),
    });

    assert.equal(tool.resolvesRiskTier, false);
  });

  test("parses raw input through inputSchema before the resolver sees it", async () => {
    let seen: unknown;

    const tool = liveTool({
      integration: "mcp",
      name: "mcp.call",
      riskTier: "high",
      replay: "safe",
      lifetime: "thread",
      resolveDescriptorConfirmed: async () => true,
      description: "t",
      inputSchema: z.object({ n: z.coerce.number() }),
      resolveRiskTier: async (input) => {
        seen = input;

        return "low";
      },
      riskTierDowngradeReason: "reviewed test policy",
      execute: async () => ({ ok: true }),
      readEvidence: () => itemEvidence([]),
    });

    const tier = await bound(tool, { n: "3" }).effectiveRiskTier(ctx);
    assert.equal(tier, "low");
    assert.deepEqual(seen, { n: 3 }, "the resolver receives the parsed (coerced) input");
  });

  test("centrally clamps an undeclared downgrade to the static tier", async () => {
    const tool = liveTool({
      integration: "mcp",
      name: "mcp.call",
      riskTier: "high",
      replay: "safe",
      lifetime: "thread",
      resolveDescriptorConfirmed: async () => true,
      description: "t",
      inputSchema: z.object({ n: z.number() }),
      resolveRiskTier: async () => "low",
      execute: async () => ({ ok: true }),
      readEvidence: () => itemEvidence([]),
    });

    assert.equal(await bound(tool, { n: 3 }).effectiveRiskTier(ctx), "high");
  });

  test("allows a declared reviewed downgrade", async () => {
    const tool = liveTool({
      integration: "mcp",
      name: "mcp.call",
      riskTier: "high",
      replay: "safe",
      lifetime: "thread",
      resolveDescriptorConfirmed: async () => true,
      description: "t",
      inputSchema: z.object({ n: z.number() }),
      resolveRiskTier: async () => "low",
      riskTierDowngradeReason: "reviewed test policy",
      execute: async () => ({ ok: true }),
      readEvidence: () => itemEvidence([]),
    });

    assert.equal(await bound(tool, { n: 3 }).effectiveRiskTier(ctx), "low");
  });

  test("an invalid resolver result fails closed to the static tier", async () => {
    const tool = liveTool({
      integration: "mcp",
      name: "mcp.call",
      riskTier: "high",
      replay: "safe",
      lifetime: "thread",
      resolveDescriptorConfirmed: async () => true,
      description: "t",
      inputSchema: z.object({ n: z.number() }),
      // Model a resolver that failed to validate a persisted or protocol value.
      resolveRiskTier: async () => asContractViolation<ToolRiskTier>("not_a_tier"),
      riskTierDowngradeReason: "reviewed test policy",
      execute: async () => ({ ok: true }),
      readEvidence: () => itemEvidence([]),
    });

    assert.equal(await bound(tool, { n: 3 }).effectiveRiskTier(ctx), "high");
  });
});
