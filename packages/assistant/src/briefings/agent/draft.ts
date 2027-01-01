/**
 * The two passes that make a briefing (ADR-0077 amendment 2027-01-01). The `boss` model gathers and
 * writes a draft. Then the `briefingWriter` model writes the final text from the same transcript,
 * through the same `dump_briefing` tool. The gather draft goes out when the writer fails.
 */

import {
  isStepCount,
  type meteredGenerateText,
  pruneMessages,
  route,
  type ModelMessage,
  type ToolSet,
} from "@alfred/ai";
import { logger } from "@alfred/logging";
import { BRIEFING_WRITER_TASK } from "./prompt";
import type { BriefingToolBag, BriefingToolName, DumpedBriefing } from "./tools";

const DUMP_TOOL = "dump_briefing" satisfies BriefingToolName;

const GATHER_MAX_STEPS = 8;

/** One draft and three corrections. */
const WRITER_MAX_STEPS = 4;

type GenerateArgs = Parameters<typeof meteredGenerateText>[0];

type GenerateResult = Awaited<ReturnType<typeof meteredGenerateText>>;

/** The arguments of one pass. The caller adds the deadline and the metering. */
type DraftCall = Pick<GenerateArgs, "model" | "instructions" | "tools" | "stopWhen"> & {
  messages: ModelMessage[];
};

export interface DraftBriefingArgs {
  readonly system: string;
  readonly seed: ModelMessage[];
  readonly bag: BriefingToolBag;
  /** The reads of the gather pass, beside the briefing's own tools. */
  readonly readTools: ToolSet;
  /** One call for each pass. The eval harness gives a call with no metering. */
  readonly generate: (pass: "gather" | "write", call: DraftCall) => Promise<GenerateResult>;
}

interface TokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface BriefingDraft {
  readonly briefing: DumpedBriefing;
  /** The model that wrote `briefing`. */
  readonly modelId: string;
  readonly steps: number;
  readonly usage: TokenCounts;
  /** What both passes said and read, after the seed, in order. */
  readonly messages: ModelMessage[];
}

/** One draft with the model that wrote it. */
interface Written {
  readonly briefing: DumpedBriefing;
  readonly modelId: string;
}

export async function draftBriefing(args: DraftBriefingArgs): Promise<BriefingDraft> {
  const { bag, seed } = args;
  const dumpTool = bag.tools[DUMP_TOOL];

  if (dumpTool === undefined) throw new Error("[briefing-agent] no dump_briefing tool");

  const gathered = await args.generate("gather", {
    model: route("boss").model(),
    instructions: args.system,
    messages: seed,
    tools: { ...bag.tools, ...args.readTools },
    stopWhen: [isStepCount(GATHER_MAX_STEPS), bag.isAccepted],
  });

  const fallback = writtenIn(gathered, bag);

  bag.discardDraft();

  // Only the facts cross: another provider's reasoning is not valid here, and the gather draft
  // would lead the writer.
  const facts = pruneMessages({
    messages: [...seed, ...gathered.responseMessages],
    reasoning: "all",
    toolCalls: [{ type: "all", tools: [DUMP_TOOL] }],
  });

  const task: ModelMessage = { role: "user", content: BRIEFING_WRITER_TASK };
  let rewritten: GenerateResult | null = null;

  try {
    rewritten = await args.generate("write", {
      model: route("briefingWriter").model(),
      instructions: args.system,
      messages: [...facts, task],
      tools: { [DUMP_TOOL]: dumpTool },
      stopWhen: [isStepCount(WRITER_MAX_STEPS), bag.isAccepted],
    });
  } catch (err) {
    if (fallback === null) throw err;

    logger.warn({ err }, "[briefing-agent] the writer failed; the gather draft goes out");
  }

  const written = (rewritten && writtenIn(rewritten, bag)) ?? fallback;

  if (written === null) {
    throw new Error(
      `[briefing-agent] no dump_briefing call left prose to send. ` +
        `finishReason=${(rewritten ?? gathered).finishReason} gatherSteps=${gathered.steps.length}`,
    );
  }

  const passes = rewritten === null ? [gathered] : [gathered, rewritten];

  const sum = (count: (usage: GenerateResult["usage"]) => number | undefined) =>
    passes.reduce((total, pass) => total + (count(pass.usage) ?? 0), 0);

  return {
    ...written,
    steps: passes.reduce((total, pass) => total + pass.steps.length, 0),
    usage: {
      inputTokens: sum((usage) => usage.inputTokens),
      outputTokens: sum((usage) => usage.outputTokens),
      totalTokens: sum((usage) => usage.totalTokens),
    },
    messages: [
      ...gathered.responseMessages,
      ...(rewritten === null ? [] : [task, ...rewritten.responseMessages]),
    ],
  };
}

/**
 * The draft that a pass left in the bag, and the model of the step that wrote it. A `tool-result`
 * part exists only when `execute` returned, and a `dump_briefing` that returned is the only writer
 * of the draft. A fallback leg can serve one step, so the last step does not always name the writer.
 */
function writtenIn(result: GenerateResult, bag: BriefingToolBag): Written | null {
  const briefing = bag.getDumped();

  const step = result.steps.findLast((s) => s.toolResults.some((r) => r.toolName === DUMP_TOOL));

  return briefing === null || step === undefined
    ? null
    : { briefing, modelId: step.response.modelId };
}
