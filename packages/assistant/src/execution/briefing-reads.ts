import type { ToolSet } from "@alfred/ai";
import { CODE_RUN_TOOL, DAILY_BRIEFING_WORKFLOW_SLUG, type ToolName } from "@alfred/contracts";
import { readIntegrationAvailability } from "@alfred/assistant/connections";
import { callableScriptReads } from "./connected-summary";
import {
  codeRunIndexPaths,
  executeToolCallRound,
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

class AlfredReads extends Context.Service<AlfredReads, readonly BackgroundRead[]>()(
  "AlfredReads",
) {}

class IntegrationReads extends Context.Service<IntegrationReads, readonly BackgroundRead[]>()(
  "IntegrationReads",
) {}

class WebReads extends Context.Service<WebReads, readonly BackgroundRead[]>()("WebReads") {}

/** The briefing can read from each of these layers. No layer supplies a write. */
const briefingReads = Effect.gen(function* () {
  const local = yield* AlfredReads;
  const connected = yield* IntegrationReads;
  const web = yield* WebReads;

  return [...local, ...connected, ...web];
});

/**
 * The same declarations drive the index and the dispatch cap. Only the script can invoke
 * mcp.call, through mcp.read and the descriptor check. A direct surface never gets the broker.
 */
export async function briefingReadTools(
  step: BriefingStep,
  noteDocumentRead: (id: string) => void,
): Promise<ToolSet> {
  const availability = await readIntegrationAvailability(step.userId);
  const script = availability.codeModeReadPath === true;

  const runContext: ToolCallRun["runContext"] & { caller: "boss" } = {
    caller: "boss",
    interaction: "background",
    ...(script ? { readPath: "code_run" } : {}),
  };

  const callable = await callableScriptReads(step.userId, availability, [], runContext);
  const local: BackgroundRead[] = [];
  const connected: BackgroundRead[] = [];
  const web: BackgroundRead[] = [];

  for (const name of callable) {
    if (!isBackgroundRead(name)) continue;

    if (name.startsWith("integrations.web.")) web.push(name);
    else if (name.startsWith("integrations.")) connected.push(name);
    else if (name.startsWith("mcp.")) {
      if (script) connected.push(name);
    } else local.push(name);
  }

  const layers = Layer.mergeAll(
    Layer.succeed(AlfredReads, local),
    Layer.succeed(IntegrationReads, connected),
    Layer.succeed(WebReads, web),
  );

  const reads = await Effect.runPromise(Effect.provide(briefingReads, layers));
  const activeNames: ToolName[] = script ? [CODE_RUN_TOOL] : reads;
  const allowedTools: ToolName[] = script ? [CODE_RUN_TOOL, ...reads] : [...reads];

  if (reads.includes("mcp.list_tools")) allowedTools.push("mcp.call");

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
    requiredCapabilities: allowedTools.map((tool) => ({ tool })),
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

    executable.execute = async (input: unknown, { toolCallId }: { toolCallId: string }) => {
      const round = await executeToolCallRound({
        run,
        transcript: [],
        activeNames,
        calls: [{ toolName, toolCallId, input }],
      });

      if (round.kind === "waiting") {
        throw new Error(`[briefing] Shared read unexpectedly waited: ${toolName}`);
      }

      for (const ref of round.calls[0]?.effects.evidence?.refs ?? []) {
        if (ref.kind === "record" && ref.store === "documents") noteDocumentRead(ref.id);
      }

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
