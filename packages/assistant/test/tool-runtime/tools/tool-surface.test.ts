import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { isToolName, type ToolAvailabilityResult, type ToolName } from "@alfred/contracts";
import { buildChatSystemPrompt } from "@alfred/assistant/chat/chat-turn";
import { toolNamesForIntegrations } from "@alfred/assistant/tool-runtime";
import {
  buildSdkToolSet,
  migrateActiveTools,
  systemToolKernel,
} from "@alfred/assistant/execution/tool-surface";
import {
  preloadToolCatalog,
  type ToolCatalogAccess,
} from "@alfred/assistant/tool-runtime/discovery";
import { registerBuiltinTools } from "../../../src/tool-runtime/builtin-tools";
import { clearToolRegistryForTests } from "@alfred/assistant/tool-runtime";
import {
  getTool,
  listKernelTools,
  listToolsForIntegration,
} from "../../../src/tool-runtime/internal/registry";

/**
 * A run checkpointed before a deploy may name a retired tool. Migration must drop
 * the unknown name, not carry a tool the dispatcher cannot resolve.
 */

// Not in INTEGRATION_ACTIONS, so `isToolName` rejects it before the registry lookup.
const RETIRED_TOOL = "system.load_integration";

before(() => {
  clearToolRegistryForTests();
  registerBuiltinTools();
});

after(() => clearToolRegistryForTests());

describe("systemToolKernel", () => {
  test("mirrors the registered kernel surface and every entry is a kernel system tool", () => {
    const kernel = systemToolKernel();
    assert.ok(kernel.length > 0, "kernel must be non-empty");
    assert.deepEqual(
      kernel.toSorted(),
      listKernelTools()
        .map((tool) => tool.name)
        .toSorted(),
    );

    for (const name of kernel) {
      const tool = getTool(name);
      assert.ok(tool, `kernel tool ${name} must be registered`);
      assert.equal(tool.integration, "system");
      assert.equal(tool.availability?.surface, "kernel");
    }
  });

  test("every system tool named by the composed chat prompt is eager or intentionally lazy", () => {
    // The artifact schemas are the largest, so they stay lazy. Prod rarely spawns, and the runtime
    // joins the child, so spawn stays lazy too (ADR-0130 decision 6). Add any other exception
    // here on purpose.
    const intentionallyLazy = new Set<ToolName>([
      "alfred.run.agents.spawn",
      "alfred.artifacts.create",
      "system.append_artifact_page",
      "system.append_artifact_section",
      "alfred.artifacts.update",
    ]);

    const prompt = buildChatSystemPrompt("Thursday, July 16, 2026", "", "");

    const namedSystemTools = new Set(
      prompt.match(/\b(?:system|alfred)(?:\.[A-Za-z_]+)+|\bintegrations\.web\.[A-Za-z]+/g) ?? [],
    );

    const kernel = new Set<string>(systemToolKernel());

    for (const name of namedSystemTools) {
      assert.ok(isToolName(name), `prompt-named tool ${name} must be a canonical tool name`);
      assert.ok(getTool(name), `prompt-named tool ${name} must be registered`);
      assert.ok(
        kernel.has(name) || intentionallyLazy.has(name),
        `prompt-named tool ${name} must be kernel or explicitly intentionally lazy`,
      );
    }

    assert.ok(namedSystemTools.has("alfred.run.agents.spawn"));
    assert.ok(!kernel.has("alfred.run.agents.spawn"));
  });
});

describe("buildSdkToolSet caller/interaction projection", () => {
  // search_tools and load_tool must survive every projection: they are the only way to reach a
  // lazy tool.
  const kernelNames = () => listKernelTools().map((t) => t.name);

  test("live chat boss projects all eight kernel tools", () => {
    const chat = Object.keys(
      buildSdkToolSet(kernelNames(), { caller: "boss", interaction: "live_chat" }),
    );

    assert.equal(chat.length, 8, `[${chat.toSorted().join(", ")}]`);
  });

  test("a background brief drops read_chat_history and ask_user (requiresLiveChat) → six", () => {
    const brief = Object.keys(
      buildSdkToolSet(kernelNames(), { caller: "boss", interaction: "background" }),
    );

    assert.equal(brief.length, 6);
    assert.ok(!brief.includes("system.read_chat_history"), `[${brief.toSorted().join(", ")}]`);
  });

  test("a sub-agent gets the same six, and spawn_sub_agent is not in the kernel", () => {
    const sub = Object.keys(
      buildSdkToolSet(kernelNames(), { caller: "sub_agent", interaction: "background" }),
    );

    assert.equal(sub.length, 6);
    assert.ok(!sub.includes("system.read_chat_history"));
    assert.ok(!sub.includes("alfred.run.agents.spawn"), `[${sub.toSorted().join(", ")}]`);
  });

  test("the ladder (search_tools + load_tool) is projected in every context", () => {
    for (const context of [
      { caller: "boss", interaction: "live_chat" },
      { caller: "boss", interaction: "background" },
      { caller: "sub_agent", interaction: "background" },
    ] as const) {
      const names = Object.keys(buildSdkToolSet(kernelNames(), context));
      assert.ok(
        names.includes("system.search_tools") && names.includes("system.load_tool"),
        `ladder missing for ${JSON.stringify(context)}: [${names.toSorted().join(", ")}]`,
      );
    }
  });
});

describe("preloadToolCatalog against the real registry", () => {
  // Path B preloads a tool. Path C leaves the model to search and load. Uses real Vercel metadata.
  interface VercelAccess {
    access: ToolCatalogAccess;
    kernelNames: ToolName[];
  }

  const vercelAccess = (): VercelAccess => {
    const kernelNames = listKernelTools().map((t) => t.name);
    const vercelNames = listToolsForIntegration("vercel").map((t) => t.name);

    return {
      kernelNames,
      access: {
        allowedIntegrations: ["vercel"],
        availability: new Map<ToolName, ToolAvailabilityResult>(
          [...kernelNames, ...vercelNames].map((name) => [name, { available: true }]),
        ),
      },
    };
  };

  test("a strong-intent prompt preloads a non-kernel vercel tool (path B)", () => {
    const { access, kernelNames } = vercelAccess();

    const selected = preloadToolCatalog({
      prompt: "list the deployments of my vercel project",
      activeTools: kernelNames,
      access,
    });

    assert.ok(selected.length > 0, "expected at least one preloaded tool");
    assert.ok(
      selected.every((n) => n.startsWith("integrations.vercel.")),
      `selected [${selected.join(", ")}]`,
    );
  });

  test("a vercel-relevant but loosely phrased ask preloads nothing → ladder only (path C)", () => {
    const { access, kernelNames } = vercelAccess();

    const selected = preloadToolCatalog({
      prompt: "give me a summary of my vercel activity",
      activeTools: kernelNames,
      access,
    });

    assert.deepEqual(selected, [], `selected [${selected.join(", ")}]`);
  });

  test("a kernel tool is never re-preloaded (already active)", () => {
    const { access, kernelNames } = vercelAccess();

    const selected = preloadToolCatalog({
      prompt: "what do you know about me? read my user context",
      activeTools: kernelNames,
      access,
    });

    assert.ok(!selected.includes("system.read_user_context"), `[${selected.join(", ")}]`);
  });
});

describe("migrateActiveTools", () => {
  test("new-format checkpoint drops a retired tool and keeps + sorts the rest", () => {
    const migrated = migrateActiveTools(
      [RETIRED_TOOL, "system.load_tool", "integrations.contacts.search"],
      undefined,
      [],
    );

    assert.deepEqual(migrated, ["integrations.contacts.search", "system.load_tool"]);
    assert.ok(!(migrated as string[]).includes(RETIRED_TOOL));
  });

  test("new-format checkpoint dedupes repeated names", () => {
    const migrated = migrateActiveTools(
      ["integrations.contacts.search", "integrations.contacts.search", "system.load_tool"],
      undefined,
      [],
    );

    assert.deepEqual(migrated, ["integrations.contacts.search", "system.load_tool"]);
  });

  test("an empty new-format checkpoint is authoritative — it does not re-seed the kernel", () => {
    assert.deepEqual(migrateActiveTools([], undefined, []), []);
  });

  test("legacy expansion drops a retired pending name but keeps kernel + integration tools", () => {
    const migrated = migrateActiveTools(undefined, ["gmail"], [RETIRED_TOOL]);
    assert.ok(!(migrated as string[]).includes(RETIRED_TOOL), "retired pending name is dropped");

    for (const name of systemToolKernel()) {
      assert.ok(migrated.includes(name), `kernel tool ${name} retained`);
    }

    for (const name of toolNamesForIntegrations(["gmail"])) {
      assert.ok(migrated.includes(name), `gmail tool ${name} retained`);
    }
  });

  test("legacy expansion never treats system as an eager integration", () => {
    const migrated = migrateActiveTools(undefined, ["system"], []);
    assert.deepEqual(migrated, systemToolKernel());
  });

  test("integration projection does not require or hide the system integration", () => {
    assert.deepEqual(
      toolNamesForIntegrations(["system"]),
      listToolsForIntegration("system")
        .map((tool) => tool.name)
        .toSorted(),
    );
  });

  test("legacy expansion unions a valid pending tool from outside the active integrations", () => {
    const migrated = migrateActiveTools(undefined, ["gmail"], ["integrations.contacts.search"]);
    assert.ok(migrated.includes("integrations.contacts.search"));
  });

  test("empty legacy state yields exactly the kernel", () => {
    const migrated = migrateActiveTools(undefined, undefined, []);
    assert.deepEqual(migrated.toSorted(), [...systemToolKernel()].toSorted());
  });
});
