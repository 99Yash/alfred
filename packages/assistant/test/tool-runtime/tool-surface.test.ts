import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { z } from "zod";
import { parseIanaTimezone } from "@alfred/contracts";

import {
  migrateRecordedToolNames,
  systemToolKernel,
} from "@alfred/assistant/execution/tool-surface";
import { currentTimeSnapshot } from "../../src/tool-runtime/internal/tools/system";
import { liveTool, registerTools } from "@alfred/assistant/tool-runtime";
import { resetToolFixtures } from "@alfred/assistant/tool-runtime/test-support";

beforeEach(resetToolFixtures);

afterEach(resetToolFixtures);

test("the default system kernel excludes loadable system capabilities", () => {
  registerTools([
    liveTool({
      integration: "system",
      action: "search_tools",
      riskTier: "no_risk",
      replay: "safe",
      lifetime: "thread",
      availability: { surface: "kernel" },
      description: "Search tools.",
      inputSchema: z.object({}).strict(),
      execute: async () => ({}),
    }),
    liveTool({
      integration: "system",
      action: "load_tool",
      riskTier: "no_risk",
      replay: "safe",
      lifetime: "thread",
      availability: { surface: "kernel" },
      description: "Load a tool.",
      inputSchema: z.object({}).strict(),
      execute: async () => ({}),
    }),
    liveTool({
      integration: "system",
      action: "current_time",
      riskTier: "no_risk",
      replay: "safe",
      lifetime: "thread",
      availability: { surface: "kernel" },
      description: "Read the current time.",
      inputSchema: z.object({}).strict(),
      execute: async () => ({}),
    }),
    liveTool({
      integration: "system",
      action: "fetch_url",
      riskTier: "no_risk",
      replay: "safe",
      lifetime: "thread",
      description: "Fetch a URL.",
      inputSchema: z.object({}).strict(),
      execute: async () => ({}),
    }),
  ]);

  assert.deepEqual(systemToolKernel(), [
    "system.current_time",
    "system.load_tool",
    "system.search_tools",
  ]);
});

test("the system kernel fails loudly when no kernel tools are registered", () => {
  assert.throws(() => systemToolKernel(), /No system tools are registered for the kernel surface/);
});

test("persisted preload attribution is narrowed without seeding the kernel", () => {
  registerTools([
    liveTool({
      integration: "system",
      action: "fetch_url",
      riskTier: "no_risk",
      replay: "safe",
      lifetime: "thread",
      description: "Fetch a URL.",
      inputSchema: z.object({}).strict(),
      execute: async () => ({}),
    }),
  ]);

  assert.deepEqual(
    migrateRecordedToolNames(["system.fetch_url", "retired.tool", "system.fetch_url"]),
    ["system.fetch_url"],
  );
  assert.deepEqual(migrateRecordedToolNames([]), []);
});

test("current time reports a deterministic local snapshot", () => {
  assert.deepEqual(
    currentTimeSnapshot(parseIanaTimezone("Asia/Kolkata"), new Date("2026-07-15T18:45:30.000Z")),
    {
      isoTime: "2026-07-15T18:45:30.000Z",
      localDate: "2026-07-16",
      localTime: "00:15:30",
      weekday: "Thursday",
      timezone: "Asia/Kolkata",
      utcOffset: "+05:30",
    },
  );
});
