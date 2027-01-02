import assert from "node:assert/strict";
import { before, describe, test } from "node:test";

import { CODE_RUN_TOOL, type ToolName, type ToolRunContext } from "@alfred/contracts";
import { z } from "zod";

import { systemToolKernel } from "@alfred/assistant/execution/tool-surface";
import {
  estimateToolSurfaceBudget,
  toolSchemaSize,
} from "@alfred/assistant/tool-runtime/schema-budget";
import {
  codeRunIndexPaths,
  resolveToolSurface,
  type RegisteredTool,
} from "@alfred/assistant/tool-runtime";
import { registerToolsRuntimeAdapter } from "@alfred/assistant/tool-runtime/surface-adapter";
import {
  evaluateToolRunContext,
  getTool,
  listRegisteredTools,
} from "../../src/tool-runtime/internal/registry";
import { registerBuiltinTools } from "../../src/tool-runtime/builtin-tools";

/**
 * Ceilings on tool-schema size. The kernel is paid on every prompt, so its
 * ceiling sits about 10% above the measurement. Each read path gets its own ceiling. The full-surface ceiling sits
 * about one small tool above it. Raise a ceiling on purpose: the bump is the review signal.
 */

// Measured 2026-10-12: kernel 12,386 B / ~3,097 tok across 10 tools; full 89,881 B across 72 tools.
// 2026-11-21: kernel 12,800 B / ~3,201 tok across 10 tools, with the short alfred.run.now
// text (275 B).
// 2026-11-22 (#1806): kernel 10,908 B / ~2,728 tok across 8 tools; the sub-agent tools left it.
// 2026-12-21 (#2032): kernel 12,012 B / ~3,004 tok across 8 tools, with the `unavailable` route
// documented in the system.search_tools description.
const KERNEL_SCHEMA_BYTES_CEILING = 13_200;

const KERNEL_SCHEMA_TOKENS_CEILING = 3_300;

// The minimum first step of a Code Mode chat: the kernel plus `system.code_run`, through the same
// projection that the chat surface uses (`resolveToolSurface`), so the reads that run only in a
// script drop out. Code Mode is the default chat read path (ADR-0124). A preload or a carried tool
// adds to it, so a real first step can be larger. The index is the one that a user with no
// connection pins: only the system reads (ADR-0130 decision 6, #1806).
// Measured 2026-11-21: 24,153 B / ~6,038 tok across 7 tools; system.code_run alone is 17,863 B.
// 2026-11-22 (#1806 part 1): 16,073 B / ~4,019 tok with the pinned index; the full index is 24,399 B.
// 2026-11-22 (#1806 part 2): 14,277 B / ~3,570 tok across 5 tools; the sub-agent tools left the kernel.
// 2026-12-21: 17,154 B / ~4,290 tok with alfred.activity.list and alfred.outputs.list.
// 2026-12-30: 20,536 B, from 18,007 B, with alfred.notes.find, get, and list. The two short reads give
// pages with no citations; get gives the full keys, the citations, and the history.
// 2027-01-02: 22,027 B with alfred.things.match, kinds, list, and get. The index now declares a type
// that more than one read returns only once, which removed 1,333 B.
// 2027-01-02: 22,832 B. The index prints the full description of the four reads of things, because
// the rule to ask when more than one thing fits is not in the first sentence.
// 2027-01-02: 22,916 B. `match` finds each reference, and `match` and `get` give `gaps`.
const CODE_RUN_FIRST_STEP_BYTES_CEILING = 23_100;

/** The context of a Code Mode chat turn (`chat-turn.ts` `chatToolRunIdentity`). */
const CODE_RUN_CHAT_CONTEXT = {
  caller: "boss",
  interaction: "live_chat",
  readPath: "code_run",
} as const satisfies ToolRunContext;

// Tools load lazily through system.load_tool, so only the kernel ceiling bounds the bytes
// that one prompt carries. This ceiling only catches a schema that grows by mistake.
// 2026-10-23: full 100,460 B after gmail.modify_message (Google REST parity, one tool per slice).
// 2026-10-23: full 98,428 B after Notion went MCP-only (-5 tools) and contacts.* (+3 tools).
const FULL_SCHEMA_BYTES_CEILING = 102_000;

/** The artifact/search giants must never bootstrap the kernel. */
const NON_KERNEL_GIANTS: readonly ToolName[] = [
  "alfred.artifacts.create",
  "alfred.artifacts.append",
  "alfred.artifacts.update",
];

function toolsByName(names: readonly ToolName[]): RegisteredTool[] {
  return names.map((name) => {
    const tool = getTool(name);
    assert.ok(tool, `${name} should be registered for this budget scenario`);

    return tool;
  });
}

describe("tool-schema budget", () => {
  before(() => {
    registerBuiltinTools();
    registerToolsRuntimeAdapter();
  });

  test("the kernel surface stays within its byte and token budget", () => {
    const budget = estimateToolSurfaceBudget(toolsByName(systemToolKernel()));
    assert.ok(
      budget.schemaBytes <= KERNEL_SCHEMA_BYTES_CEILING,
      `kernel schema is ${budget.schemaBytes} B, over the ${KERNEL_SCHEMA_BYTES_CEILING} B ceiling`,
    );
    assert.ok(
      budget.schemaTokens <= KERNEL_SCHEMA_TOKENS_CEILING,
      `kernel schema is ~${budget.schemaTokens} tok, over the ${KERNEL_SCHEMA_TOKENS_CEILING} tok ceiling`,
    );
  });

  test("the minimum first step of a Code Mode chat stays within its byte budget", () => {
    const systemReads = listRegisteredTools()
      // Like callableScriptReads, check the direct view before moving reads into Code Mode.
      .filter(
        (tool) =>
          tool.codeModeRead &&
          tool.integration === "system" &&
          evaluateToolRunContext(tool, { caller: "boss", interaction: "live_chat" }).available,
      )
      .map((tool) => tool.name);

    const surface = resolveToolSurface({
      activeNames: [...systemToolKernel(), CODE_RUN_TOOL],
      context: CODE_RUN_CHAT_CONTEXT,
      codeRunIndex: codeRunIndexPaths(systemReads),
    });

    assert.ok(surface.surfacedNames.includes(CODE_RUN_TOOL));
    assert.ok(
      surface.schemaBytes <= CODE_RUN_FIRST_STEP_BYTES_CEILING,
      `the minimum Code Mode first step is ${surface.schemaBytes} B, over the ${CODE_RUN_FIRST_STEP_BYTES_CEILING} B ceiling`,
    );
  });

  test("kernel, preloaded, and subsequently loaded surfaces grow predictably", () => {
    const kernel = estimateToolSurfaceBudget(toolsByName(systemToolKernel()));

    const preloaded = estimateToolSurfaceBudget(
      toolsByName([
        ...systemToolKernel(),
        "integrations.contacts.list",
        "integrations.contacts.search",
      ]),
    );

    const loaded = estimateToolSurfaceBudget(
      toolsByName([
        ...systemToolKernel(),
        "integrations.contacts.list",
        "integrations.contacts.search",
        "integrations.sheets.appendValues",
      ]),
    );

    const full = estimateToolSurfaceBudget([...listRegisteredTools()]);

    assert.ok(kernel.schemaBytes < preloaded.schemaBytes);
    assert.ok(preloaded.schemaBytes < loaded.schemaBytes);
    assert.ok(loaded.schemaBytes < full.schemaBytes);
    assert.ok(
      kernel.schemaBytes * 3 < full.schemaBytes,
      `kernel (${kernel.schemaBytes} B) is not a small fraction of full (${full.schemaBytes} B)`,
    );
  });

  test("the full surface stays within its byte budget", () => {
    const budget = estimateToolSurfaceBudget([...listRegisteredTools()]);
    assert.ok(
      budget.schemaBytes <= FULL_SCHEMA_BYTES_CEILING,
      `full schema is ${budget.schemaBytes} B, over the ${FULL_SCHEMA_BYTES_CEILING} B ceiling`,
    );
  });

  test("the large artifact/search schemas are never in the kernel", () => {
    const kernel = new Set(systemToolKernel());

    for (const giant of NON_KERNEL_GIANTS) {
      assert.ok(!kernel.has(giant), `${giant} must stay lazy, not bootstrap the kernel`);
    }
  });

  test("per-tool sizes are deterministic and memoized to a stable value", () => {
    const tool = getTool("integrations.web.search");
    assert.ok(tool, "integrations.web.search should be registered");

    const first = toolSchemaSize(tool);
    const second = toolSchemaSize(tool);
    assert.deepEqual(first, second);
    assert.ok(first.bytes > 0);
    assert.ok(first.tokens > 0);
  });

  test("tools sharing one schema keep distinct name/description sizes", () => {
    const sharedSchema = z.object({ query: z.string() });

    const compact = toolSchemaSize({
      name: "integrations.contacts.search",
      description: "Search contacts",
      modelInputSchema: sharedSchema,
    });

    const verbose = toolSchemaSize({
      name: "integrations.contacts.list",
      description: "List saved contacts and the people the user emailed across Google Contacts",
      modelInputSchema: sharedSchema,
    });

    assert.ok(verbose.bytes > compact.bytes);
    assert.ok(verbose.tokens > compact.tokens);
  });

  test("reports UTF-8 bytes separately from character-based token estimates", () => {
    const ascii = toolSchemaSize({
      name: "integrations.contacts.search",
      description: "Search contacts - quickly",
      modelInputSchema: z.object({}),
    });

    const unicode = toolSchemaSize({
      name: "integrations.contacts.search",
      description: "Search contacts — quickly",
      modelInputSchema: z.object({}),
    });

    assert.equal(unicode.tokens, ascii.tokens);
    assert.ok(unicode.bytes > ascii.bytes);
  });
});
