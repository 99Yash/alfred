import type { ToolSet } from "@alfred/ai";
import {
  BRIEFING_WORKFLOW_SLUGS,
  CODE_RUN_TOOL,
  type BriefingSlot,
  isJsonObject,
  toJsonValue,
  type ChatConnectNudge,
  type ToolName,
} from "@alfred/contracts";
import { sha256Canonical } from "@alfred/db/hash";
import { readIntegrationAvailability, type ActivityWindow } from "@alfred/assistant/connections";
import { getWorkflow } from "./registry";
import {
  callableScriptReads,
  connectedReadsText,
  readableMcpConnections,
} from "./connected-summary";
import {
  codeRunIndexPaths,
  executeToolCallRound,
  MCP_CALL_EVIDENCE_STORE,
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
> & {
  briefingDate: string;
  slot: BriefingSlot;
  activityWindow: ActivityWindow;
};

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

interface LayeredReads {
  readonly alfred: readonly AlfredRead[];
  readonly integrations: readonly IntegrationRead[];
  readonly web: readonly WebRead[];
  readonly mcp: readonly McpRead[];
}

/** Split the reads admitted by the revision and the live checks by layer. */
function layerReads(reads: readonly BackgroundRead[]): LayeredReads {
  const alfred: AlfredRead[] = [];
  const web: WebRead[] = [];
  const mcp: McpRead[] = [];
  const integrations: IntegrationRead[] = [];

  for (const name of reads) {
    if (isAlfredRead(name)) alfred.push(name);
    else if (isWebRead(name)) web.push(name);
    else if (isMcpRead(name)) mcp.push(name);
    else integrations.push(name);
  }

  return { alfred, integrations, web, mcp };
}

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
  const layers = layerReads(callable);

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

export interface BriefingReads {
  readonly tools: ToolSet;
  /** The connected services that this run can read, for the request. Empty when there is none. */
  readonly connectedReads: string;
}

/** What the reads of the run tell the briefing, beside their results. */
export interface BriefingReadNotes {
  readonly document: (id: string) => void;
  /** The evidence key of an MCP response (ADR-0139 decision 10). */
  readonly evidence?: (key: string) => void;
  /** One typed repair that a read reported, from its dispatch result (ADR-0138). */
  readonly repair?: (repair: ChatConnectNudge) => void;
}

/**
 * The same declarations drive the index and the dispatch cap. The MCP broker stays out of the
 * direct surface: only `mcp.call` may carry a ref, and the run adds it beside `mcp.list_tools`.
 */
export async function briefingReadTools(
  step: BriefingStep,
  note: BriefingReadNotes,
): Promise<BriefingReads> {
  const workflow = BRIEFING_WORKFLOW_SLUGS[step.slot];
  const revision = getWorkflow(workflow)?.definitionTools;

  if (!revision) throw new Error("[briefing] Missing revision tools");

  const availability = await readIntegrationAvailability(step.userId);
  const script = availability.codeModeReadPath === true && revision.includes(CODE_RUN_TOOL);

  const runContext: ToolCallRun["runContext"] & { caller: "boss" } = {
    caller: "boss",
    interaction: "background",
    briefing: {
      date: step.briefingDate,
      slot: step.slot,
      activityWindow: step.activityWindow,
    },
    ...(script ? { readPath: "code_run" } : {}),
  };

  // The live connection checks narrow the revision's definition: a read stays only when the
  // user's connections and policies admit it in this run. A declared read that can still wait
  // for a card is not a background read, so it leaves here.
  const callable: readonly BackgroundRead[] = (
    await callableScriptReads(step.userId, availability, [], runContext)
  )
    .filter(isBackgroundRead)
    .filter(
      (name) => revision.includes(name) && (!isMcpRead(name) || revision.includes(MCP_CALL_TOOL)),
    );

  const reads = await Effect.runPromise(
    Effect.provide(briefingReads, briefingLayers(callable, script)),
  );

  const activeNames: ToolName[] = script ? [CODE_RUN_TOOL] : reads;
  const allowedTools: ToolName[] = script ? [CODE_RUN_TOOL, ...reads] : [...reads];

  if (reads.includes(MCP_LIST_TOOL)) allowedTools.push(MCP_CALL_TOOL);

  const run: ToolCallRun = {
    runId: step.runId,
    stepId: step.stepId,
    attempt: step.attempt,
    fence: step.fence,
    workflow,
    userId: step.userId,
    timezone: step.timezone,
    caller: "boss",
    runContext,
    allowedTools,
    requiredCapabilities: revision.map((tool) => ({ tool })),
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

      // An MCP response can hold no document and no loop, so code makes its key from the tool and
      // the hash of the response. The same response gives the same key.
      const evidenceKeys: { read: string; evidenceKey: string }[] = [];

      for (const ref of round.calls[0]?.effects.evidence?.refs ?? []) {
        if (ref.kind !== "record") continue;

        if (ref.store === "documents") note.document(ref.id);

        if (ref.store === MCP_CALL_EVIDENCE_STORE) {
          const evidenceKey = `read:${sha256Canonical({ id: ref.id, hash: ref.hash })}`;
          note.evidence?.(evidenceKey);
          evidenceKeys.push({ read: ref.id, evidenceKey });
        }
      }

      // A repair that the read reported keeps its typed target, so the briefing builds the
      // account's row from it (ADR-0138 amendment 2026-12-07, decision 1).
      for (const repair of round.calls[0]?.connectNudges ?? []) note.repair?.(repair);

      const message = round.transcript[0];
      const part = message?.role === "tool" ? message.content[0] : undefined;
      const output = part?.type === "tool-result" ? part.output : undefined;

      if (output?.type === "json" || output?.type === "error-json") {
        const value = toJsonValue(output.value);

        return evidenceKeys.length > 0 && isJsonObject(value)
          ? { ...value, evidenceKeys }
          : output.value;
      }

      throw new Error(`[briefing] Shared read has no result: ${toolName}`);
    };

    tools[toolName] = executable;
  }

  return {
    tools,
    connectedReads: connectedReadsText(
      reads,
      // Without the MCP broker, the run can read no server, so there is nothing to look up.
      reads.includes(MCP_LIST_TOOL) ? await readableMcpConnections(step.userId, runContext) : [],
    ),
  };
}
