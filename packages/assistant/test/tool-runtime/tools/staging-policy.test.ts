import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { z } from "zod";
import type { IntegrationAvailabilitySnapshot } from "@alfred/contracts";

import { clearToolRegistryForTests, liveTool } from "@alfred/assistant/tool-runtime";
import { resolveToolAvailability, registerTool } from "../../../src/tool-runtime/internal/registry";

afterEach(() => {
  clearToolRegistryForTests();
});

function tool(args: {
  name: "alfred.run.scratch.read" | "integrations.web.search";
  staging?: "fast_path" | "confirm";
  riskTier?: "no_risk" | "high";
  dynamicRisk?: boolean;
  policyGateWaiver?: string;
}) {
  return liveTool({
    integration: "system",
    name: args.name,
    riskTier: args.riskTier ?? "no_risk",
    replay: "safe",
    lifetime: "thread",
    description: "test tool",
    ...(args.staging ? { staging: args.staging } : {}),
    ...(args.dynamicRisk ? { resolveRiskTier: async () => "high" as const } : {}),
    ...(args.policyGateWaiver ? { policyGateWaiver: args.policyGateWaiver } : {}),
    inputSchema: z.object({}).loose(),
    execute: async () => ({ ok: true }),
  });
}

/** A non-`system` tool, so its policy mode comes from the user's policy. */
function sheetsTool(args: { staging?: "fast_path"; policyGateWaiver?: string }) {
  return liveTool({
    integration: "sheets",
    name: "integrations.sheets.appendValues",
    riskTier: "medium",
    replay: "safe",
    lifetime: "thread",
    description: "test sheets write",
    ...(args.staging ? { staging: args.staging } : {}),
    ...(args.policyGateWaiver ? { policyGateWaiver: args.policyGateWaiver } : {}),
    inputSchema: z.object({}).loose(),
    execute: async () => ({ ok: true }),
  });
}

describe("the staging policy is declared, and defaults to staged", () => {
  test("an omitted policy resolves to `staged`", () => {
    assert.equal(tool({ name: "integrations.web.search" }).staging, "staged");
  });

  test("a declared policy survives the registry boundary", () => {
    assert.equal(
      tool({ name: "alfred.run.scratch.read", staging: "fast_path" }).staging,
      "fast_path",
    );
    assert.equal(tool({ name: "alfred.run.scratch.read", staging: "confirm" }).staging, "confirm");
  });
});

describe("the fast path may not waive an approval a tool could require", () => {
  test("registering a high-tier fast-path tool throws at boot", () => {
    assert.throws(
      () =>
        registerTool(
          tool({ name: "integrations.web.search", staging: "fast_path", riskTier: "high" }),
        ),
      /staging='fast_path'.*riskTier='high'/s,
    );
  });

  test("registering a fast-path tool with a dynamic risk tier throws at boot", () => {
    assert.throws(
      () =>
        registerTool(
          tool({ name: "integrations.web.search", staging: "fast_path", dynamicRisk: true }),
        ),
      /resolveRiskTier/,
    );
  });

  test("a no-risk fast-path tool registers", () => {
    assert.doesNotThrow(() =>
      registerTool(tool({ name: "alfred.run.scratch.read", staging: "fast_path" })),
    );
  });

  test("a high-tier tool on the default staged path registers", () => {
    assert.doesNotThrow(() =>
      registerTool(tool({ name: "integrations.web.search", riskTier: "high" })),
    );
  });

  // Only `system` is forced to autonomy, so a non-system fast path would skip a real approval.
  test("a mid-tier non-system fast-path tool throws without a named waiver", () => {
    assert.throws(
      () => registerTool(sheetsTool({ staging: "fast_path" })),
      /only 'system' is forced to autonomy/,
    );
  });

  test("a non-system fast-path tool registers once the waiver names the reason", () => {
    assert.doesNotThrow(() =>
      registerTool(sheetsTool({ staging: "fast_path", policyGateWaiver: "local read, #540 #5" })),
    );
  });

  test("a waiver without the fast path throws — nothing waives that tool's gate", () => {
    assert.throws(
      () => registerTool(sheetsTool({ policyGateWaiver: "local read" })),
      /does not declare staging='fast_path'/,
    );
  });
});

describe("resolveToolAvailability reads the credential snapshot only when it could matter", () => {
  const exploding = () =>
    Promise.reject(new Error("loadSnapshot must not be called for this tool"));

  test("a `system.*` tool resolves from the registration with no snapshot read", async () => {
    const result = await resolveToolAvailability({
      tool: tool({ name: "integrations.web.search" }),
      allowed: new Set(),
      context: { caller: "boss", interaction: "live_chat" },
      loadSnapshot: exploding,
    });

    assert.deepEqual(result, { available: true });
  });

  test("an `mcp.*` tool resolves with no snapshot read", async () => {
    // `mcp` health is not in the snapshot. A snapshot read would mark every MCP tool
    // `not_connected`.
    const mcpListTools = liveTool({
      integration: "mcp",
      name: "mcp.list_tools",
      riskTier: "no_risk",
      replay: "safe",
      lifetime: "thread",
      description: "test mcp list_tools",
      staging: "fast_path",
      inputSchema: z.object({}).loose(),
      execute: async () => ({ ok: true }),
    });

    const result = await resolveToolAvailability({
      tool: mcpListTools,
      allowed: new Set(),
      context: { caller: "boss", interaction: "live_chat" },
      loadSnapshot: exploding,
    });

    assert.deepEqual(result, { available: true });
  });

  test("a context-gate refusal short-circuits before any snapshot read", async () => {
    const contactsSearch = liveTool({
      integration: "contacts",
      name: "integrations.contacts.search",
      riskTier: "no_risk",
      replay: "safe",
      lifetime: "thread",
      description: "test contacts search",
      availability: { callers: ["boss"] },
      inputSchema: z.object({}).loose(),
      execute: async () => ({ ok: true }),
    });

    const result = await resolveToolAvailability({
      tool: contactsSearch,
      allowed: new Set(),
      context: { caller: "sub_agent", interaction: "live_chat" },
      loadSnapshot: exploding,
    });

    assert.equal(result.available, false);

    assert.equal(result.code, "wrong_caller");
  });

  test("a credential-bearing tool DOES read the snapshot, and honors its health", async () => {
    const contactsSearch = liveTool({
      integration: "contacts",
      name: "integrations.contacts.search",
      riskTier: "no_risk",
      replay: "safe",
      lifetime: "thread",
      description: "test contacts search",
      inputSchema: z.object({}).loose(),
      execute: async () => ({ ok: true }),
    });

    let reads = 0;

    const snapshot: IntegrationAvailabilitySnapshot = {
      integrations: new Map([["contacts", { health: "needs_reauth", accountLabel: null }]]),
      providers: new Map(),
      passthroughEnabled: new Map(),
    };

    const result = await resolveToolAvailability({
      tool: contactsSearch,
      allowed: new Set(),
      context: { caller: "boss", interaction: "live_chat" },
      loadSnapshot: async () => {
        reads += 1;

        return snapshot;
      },
    });

    assert.equal(reads, 1);
    assert.equal(result.available, false);

    assert.equal(result.code, "needs_reauth");
  });
});
