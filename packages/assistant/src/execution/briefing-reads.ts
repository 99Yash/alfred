import type { ToolSet } from "@alfred/ai";
import {
  CODE_RUN_TOOL,
  DAILY_BRIEFING_WORKFLOW_SLUG,
  type ChatConnectNudge,
  isToolName,
  type ToolName,
} from "@alfred/contracts";
import { readIntegrationAvailability } from "@alfred/assistant/connections";
import { callableScriptReads } from "./connected-summary";
import {
  codeRunIndexPaths,
  executeToolCallRound,
  GUEST_OUTPUT_TYPES,
  resolveToolSurface,
  type ToolCallRun,
} from "@alfred/assistant/tool-runtime";
import {
  isBackgroundRead,
  type BackgroundRead,
} from "@alfred/assistant/tool-runtime/approval-rule";
import { Context, Effect, Layer } from "effect";

type BriefingStep = Pick<
  ToolCallRun,
  "userId" | "timezone" | "runId" | "stepId" | "attempt" | "fence"
>;

const MCP_LIST_TOOL = "mcp.list_tools" satisfies ToolName;

const MCP_CALL_TOOL = "mcp.call" satisfies ToolName;

/**
 * The read layers of the briefing run (harness.md §6). Each layer owns its names by type, so a
 * read of one layer cannot be dispatched by another: the compiler holds the boundary. The old
 * `system.*` name stays in the Alfred layer until its step renames it (run-surface.md decision 17).
 */
type AlfredRead = Extract<BackgroundRead, `alfred.${string}` | "system.read_user_context">;

type WebRead = Extract<BackgroundRead, `integrations.web.${string}`>;

type McpRead = Extract<BackgroundRead, `mcp.${string}`>;

type IntegrationRead = Exclude<BackgroundRead, AlfredRead | WebRead | McpRead>;

class AlfredReads extends Context.Service<AlfredReads, readonly AlfredRead[]>()("AlfredReads") {}

class IntegrationReads extends Context.Service<IntegrationReads, readonly IntegrationRead[]>()(
  "IntegrationReads",
) {}

class WebReads extends Context.Service<WebReads, readonly WebRead[]>()("WebReads") {}

/** The script's MCP reads. A direct surface never gets them; the layer is empty when no script runs. */
class McpReads extends Context.Service<McpReads, readonly McpRead[]>()("McpReads") {}

function isAlfredRead(name: BackgroundRead): name is AlfredRead {
  return name.startsWith("alfred.") || name === "system.read_user_context";
}

function isWebRead(name: BackgroundRead): name is WebRead {
  return name.startsWith("integrations.web.");
}

function isMcpRead(name: BackgroundRead): name is McpRead {
  return name.startsWith("mcp.");
}

/**
 * The capability definition of the briefing revision (harness.md §6): the background reads each
 * layer authorizes, by the layer's own type, before the live connection checks narrow it. It
 * comes from the guest index, which declares each read with its output, and not from the live
 * availability read, so `requiredCapabilities` is an independent statement of what the revision
 * authorizes. The live checks narrow it to `allowedTools`.
 */
const BRIEFING_REVISION_READS: readonly BackgroundRead[] = Object.keys(GUEST_OUTPUT_TYPES)
  .filter(isToolName)
  .filter(isBackgroundRead);

interface LayeredReads {
  readonly alfred: readonly AlfredRead[];
  readonly integrations: readonly IntegrationRead[];
  readonly web: readonly WebRead[];
  readonly mcp: readonly McpRead[];
}

/** One classifier for the definition and the live layers, so the two cannot disagree. */
function layerReads(
  reads: readonly BackgroundRead[],
  into: { alfred: AlfredRead[]; integrations: IntegrationRead[]; web: WebRead[]; mcp: McpRead[] },
): void {
  for (const name of reads) {
    if (isAlfredRead(name)) into.alfred.push(name);
    else if (isWebRead(name)) into.web.push(name);
    else if (isMcpRead(name)) into.mcp.push(name);
    else into.integrations.push(name);
  }
}

const REVISION_CAPABILITIES: LayeredReads = (() => {
  const layers = { alfred: [], integrations: [], web: [], mcp: [] };

  layerReads(BRIEFING_REVISION_READS, layers);

  return layers;
})();

/**
 * The run's reads, joined inside Effect. Each service contributes only names of its own type, so
 * the join cannot mix layers: a name that leaves its layer fails the type of the service that
 * carries it.
 */
const briefingReads = Effect.gen(function* () {
  const alfred = yield* AlfredReads;
  const connected = yield* IntegrationReads;
  const web = yield* WebReads;
  const mcp = yield* McpReads;

  return [...alfred, ...connected, ...web, ...mcp];
});

/** The briefing's layers over one live read: each layer keeps only the names of its own type. */
function briefingLayers(
  callable: readonly BackgroundRead[],
  script: boolean,
): Layer.Layer<AlfredReads | IntegrationReads | WebReads | McpReads> {
  const layers = { alfred: [], integrations: [], web: [], mcp: [] };

  layerReads(callable, layers);

  return Layer.mergeAll(
    Layer.effect(AlfredReads, Effect.succeed(layers.alfred)),
    Layer.effect(IntegrationReads, Effect.succeed(layers.integrations)),
    Layer.effect(WebReads, Effect.succeed(layers.web)),
    // Only the script invokes the MCP reads: through `mcp.read` and the descriptor check.
    script && layers.mcp.length > 0
      ? Layer.effect(McpReads, Effect.succeed(layers.mcp))
      : Layer.succeed(McpReads, []),
  );
}

/**
 * The same declarations drive the index and the dispatch cap. The MCP broker stays out of the
 * direct surface: only `mcp.call` may carry a ref, and the run adds it beside `mcp.list_tools`.
 */
export async function briefingReadTools(
  step: BriefingStep,
  noteDocumentRead: (id: string) => void,
  /** One typed repair that a read reported, from its dispatch result (ADR-0138). */
  noteRepair?: (repair: ChatConnectNudge) => void,
): Promise<ToolSet> {
  const availability = await readIntegrationAvailability(step.userId);
  const script = availability.codeModeReadPath === true;

  const runContext: ToolCallRun["runContext"] & { caller: "boss" } = {
    caller: "boss",
    interaction: "background",
    ...(script ? { readPath: "code_run" } : {}),
  };

  // The live connection checks narrow the revision's definition: a read stays only when the
  // user's connections and policies admit it in this run. A declared read that can still wait
  // for a card is not a background read, so it leaves here.
  const callable: readonly BackgroundRead[] = (
    await callableScriptReads(step.userId, availability, [], runContext)
  ).filter(isBackgroundRead);

  const reads = await Effect.runPromise(
    Effect.provide(briefingReads, briefingLayers(callable, script)),
  );

  const activeNames: ToolName[] = script ? [CODE_RUN_TOOL] : reads;
  const allowedTools: ToolName[] = script ? [CODE_RUN_TOOL, ...reads] : [...reads];

  if (reads.includes("mcp.list_tools")) allowedTools.push("mcp.call");

  // The revision's own statement of what it authorizes: the definition, not the narrowed set.
  // Dispatch requires one binding for each allowed tool, so the definition covers them all.
  const requiredNames: ToolName[] = [];

  if (script) requiredNames.push(CODE_RUN_TOOL);
  requiredNames.push(...REVISION_CAPABILITIES.alfred);
  requiredNames.push(...REVISION_CAPABILITIES.integrations);
  requiredNames.push(...REVISION_CAPABILITIES.web);

  if (script) requiredNames.push(CODE_RUN_TOOL);

  // The MCP reads are allowed in both paths, direct and script, so each needs its binding.
  const mcpAllowed = reads.filter(isMcpRead);

  if (mcpAllowed.length > 0) requiredNames.push(...mcpAllowed);

  if (reads.includes(MCP_LIST_TOOL)) requiredNames.push(MCP_CALL_TOOL);

  const run: ToolCallRun = {
    runId: step.runId,
    stepId: step.stepId,
    attempt: step.attempt,
    fence: step.fence,
    workflow: DAILY_BRIEFING_WORKFLOW_SLUG,
    userId: step.userId,
    timezone: step.timezone,
    caller: "boss",
    runContext,
    allowedTools,
    requiredCapabilities: requiredNames.map((tool) => ({ tool })),
  };

  const surface = resolveToolSurface({
    activeNames,
    context: runContext,
    codeRunIndex: script ? codeRunIndexPaths(reads) : undefined,
  });

  const tools: ToolSet = {};

  for (const toolName of activeNames) {
    const definition = surface.tools[toolName];

    if (definition === undefined) throw new Error(`[briefing] Missing shared read: ${toolName}`);

    const executable = { ...definition };

    executable.execute = async (
      input: unknown,
      options: { toolCallId: string; abortSignal?: AbortSignal },
    ) => {
      // The composer's deadline cancels the read with it (#286). A read of a cancelled run
      // refuses at once, instead of holding the step until its own deadline.
      if (options.abortSignal?.aborted) {
        throw new Error(`[briefing] Composer read cancelled: ${toolName}`);
      }

      const round = await executeToolCallRound({
        run: { ...run, ...(options.abortSignal ? { signal: options.abortSignal } : {}) },
        transcript: [],
        activeNames,
        calls: [{ toolName, toolCallId: options.toolCallId, input }],
      });

      if (round.kind === "waiting") {
        throw new Error(`[briefing] Shared read unexpectedly waited: ${toolName}`);
      }

      for (const ref of round.calls[0]?.effects.evidence?.refs ?? []) {
        if (ref.kind === "record" && ref.store === "documents") noteDocumentRead(ref.id);
      }

      // A repair that the read reported keeps its typed target, so the briefing builds the
      // account's row from it (ADR-0138 amendment 2026-12-07, decision 1).
      for (const repair of round.calls[0]?.connectNudges ?? []) noteRepair?.(repair);

      const message = round.transcript[0];
      const part = message?.role === "tool" ? message.content[0] : undefined;
      const output = part?.type === "tool-result" ? part.output : undefined;

      if (output?.type === "json" || output?.type === "error-json") return output.value;

      throw new Error(`[briefing] Shared read has no result: ${toolName}`);
    };

    tools[toolName] = executable;
  }

  return tools;
}
