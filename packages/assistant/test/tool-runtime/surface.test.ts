import type { TranscriptMessage } from "@alfred/ai";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { z } from "zod";
import type { IntegrationAvailabilitySnapshot } from "@alfred/contracts";

import {
  availableToolNamesByIntegration,
  resolveToolSurface,
  restoreToolSurface,
  selectToolPreload,
  toolNamesForIntegrations,
} from "@alfred/assistant/tool-runtime";
import { liveTool, registerTools } from "@alfred/assistant/tool-runtime";
import { resetToolFixtures } from "@alfred/assistant/tool-runtime/test-support";

beforeEach(resetToolFixtures);

afterEach(resetToolFixtures);

function registerSurfaceFixtures(): void {
  registerTools([
    liveTool({
      integration: "system",
      name: "system.search_tools",
      riskTier: "no_risk",
      replay: "safe",
      lifetime: "thread",
      availability: { surface: "kernel" },
      description: "Search tools.",
      inputSchema: z.object({ query: z.string() }).strict(),
      execute: async () => ({}),
    }),
    liveTool({
      integration: "system",
      name: "system.read_chat_history",
      riskTier: "no_risk",
      replay: "safe",
      lifetime: "thread",
      availability: { surface: "kernel", requiresLiveChat: true },
      description: "Read chat history.",
      inputSchema: z.object({}).strict(),
      execute: async () => ({}),
    }),
    liveTool({
      integration: "contacts",
      name: "integrations.contacts.search",
      riskTier: "low",
      replay: "safe",
      lifetime: "thread",
      description: "Search contacts.",
      inputSchema: z.object({ query: z.string() }).strict(),
      execute: async () => ({}),
    }),
  ]);
}

test("restores a legacy surface through the registered tool catalog", () => {
  registerSurfaceFixtures();

  assert.deepEqual(
    restoreToolSurface({
      kind: "legacy",
      integrationNames: ["contacts", "system"],
      pendingNames: ["retired.tool"],
    }),
    ["integrations.contacts.search", "system.read_chat_history", "system.search_tools"],
  );
});

test("projects the exact caller-visible schemas and matching metrics", () => {
  registerSurfaceFixtures();

  const surface = resolveToolSurface({
    activeNames: [
      "integrations.contacts.search",
      "system.read_chat_history",
      "system.search_tools",
    ],
    context: { caller: "boss", interaction: "background" },
  });

  assert.deepEqual(surface.surfacedNames, ["integrations.contacts.search", "system.search_tools"]);
  assert.deepEqual(surface.loadedNames, ["integrations.contacts.search"]);
  assert.deepEqual(Object.keys(surface.tools).toSorted(), surface.surfacedNames);
  assert.equal(surface.kernelCount, 1);
  assert.ok(surface.schemaBytes > 0);
  assert.ok(surface.schemaTokens > 0);
});

test("resets cached projections with the shared tool fixture lifecycle", () => {
  registerSurfaceFixtures();

  const first = resolveToolSurface({
    activeNames: ["integrations.contacts.search"],
    context: { caller: "boss", interaction: "live_chat" },
  });

  assert.equal(first.tools["integrations.contacts.search"]?.description, "Search contacts.");

  resetToolFixtures();
  registerTools([
    liveTool({
      integration: "contacts",
      name: "integrations.contacts.search",
      riskTier: "low",
      replay: "safe",
      lifetime: "thread",
      description: "Search a different fixture.",
      inputSchema: z.object({ query: z.string() }).strict(),
      execute: async () => ({}),
    }),
  ]);

  const second = resolveToolSurface({
    activeNames: ["integrations.contacts.search"],
    context: { caller: "boss", interaction: "live_chat" },
  });

  assert.equal(
    second.tools["integrations.contacts.search"]?.description,
    "Search a different fixture.",
  );
});

test("lists integration tools without requiring a kernel", () => {
  registerTools([
    liveTool({
      integration: "contacts",
      name: "integrations.contacts.search",
      riskTier: "low",
      replay: "safe",
      lifetime: "thread",
      description: "Search contacts.",
      inputSchema: z.object({ query: z.string() }).strict(),
      execute: async () => ({}),
    }),
  ]);

  assert.deepEqual(toolNamesForIntegrations(["contacts", "system"]), [
    "integrations.contacts.search",
  ]);
});

test("groups available tool names by integration, sorted, honoring the allowlist", () => {
  registerTools([
    // Register search before get so a lost sort reorders the output.
    liveTool({
      integration: "contacts",
      name: "integrations.contacts.search",
      riskTier: "low",
      replay: "safe",
      lifetime: "thread",
      description: "Search contacts.",
      inputSchema: z.object({ query: z.string() }).strict(),
      execute: async () => ({}),
    }),
    liveTool({
      integration: "contacts",
      name: "integrations.contacts.get",
      riskTier: "low",
      replay: "safe",
      lifetime: "thread",
      description: "Read a contact.",
      inputSchema: z.object({ id: z.string() }).strict(),
      execute: async () => ({}),
    }),
    liveTool({
      integration: "vercel",
      name: "integrations.vercel.listProjects",
      riskTier: "low",
      replay: "safe",
      lifetime: "thread",
      description: "List Vercel projects.",
      inputSchema: z.object({}).strict(),
      execute: async () => ({}),
    }),
  ]);

  const availability: IntegrationAvailabilitySnapshot = {
    integrations: new Map([
      ["contacts", { health: "active" as const, accountLabel: null }],
      ["vercel", { health: "active" as const, accountLabel: null }],
      ["calendar", { health: "needs_reauth" as const, accountLabel: null }],
    ]),
    providers: new Map(),
    passthroughEnabled: new Map(),
  };

  const context = { caller: "boss" as const, interaction: "live_chat" as const };

  const grouped = availableToolNamesByIntegration({
    availability,
    allowedIntegrations: ["contacts", "vercel"],
    context,
  });

  assert.deepEqual(grouped.get("contacts"), [
    "integrations.contacts.get",
    "integrations.contacts.search",
  ]);
  assert.deepEqual(grouped.get("vercel"), ["integrations.vercel.listProjects"]);

  // The allowlist removes Vercel even though its credentials are healthy.
  const contactsOnly = availableToolNamesByIntegration({
    availability,
    allowedIntegrations: ["contacts"],
    context,
  });

  assert.deepEqual(contactsOnly.get("contacts"), [
    "integrations.contacts.get",
    "integrations.contacts.search",
  ]);
  assert.equal(contactsOnly.has("vercel"), false);
});

test("selects an exact available preload through the workflow allowlist", async () => {
  registerSurfaceFixtures();

  const availability: IntegrationAvailabilitySnapshot = {
    integrations: new Map([["contacts", { health: "active" as const, accountLabel: null }]]),
    providers: new Map(),
    passthroughEnabled: new Map(),
  };

  const transcript: TranscriptMessage[] = [
    { role: "user", content: "integrations.contacts.search" },
  ];

  const allowed = await selectToolPreload({
    userId: "user_1",
    transcript,
    allowedIntegrations: ["contacts"],
    activeNames: ["system.search_tools"],
    context: { caller: "boss", interaction: "live_chat" },
    availability,
  });

  assert.equal(allowed.promptChars, transcript[0]?.content.length);
  assert.deepEqual(allowed.selectedNames, ["integrations.contacts.search"]);

  const disallowed = await selectToolPreload({
    userId: "user_1",
    transcript,
    allowedIntegrations: ["calendar"],
    activeNames: ["system.search_tools"],
    context: { caller: "boss", interaction: "live_chat" },
    availability,
  });

  assert.deepEqual(disallowed.selectedNames, []);
});
