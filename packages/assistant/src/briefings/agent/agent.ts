import {
  route,
  meteredGenerateText,
  isStepCount,
  untrustedText,
  type ModelMessage,
  type TranscriptMessage,
} from "@alfred/ai";
import {
  assertNever,
  boundForModel,
  isJsonObject,
  toJsonValue,
  type BoundedResult,
  type JsonValue,
  type BriefingFootprintVerdict,
  type BriefingGather,
  type BriefingLoop,
  type DayShape,
  type GatherInput,
  type GatherProvenance,
  type IanaTimezone,
} from "@alfred/contracts";
import {
  BROKEN_CONNECTION_GUIDANCE,
  describeBrokenConnection,
  type ActivityWindow,
  type BrokenConnection,
} from "@alfred/assistant/connections";
import {
  renderInstructionsInWords,
  type InstructionsInWordsRead,
} from "@alfred/assistant/knowledge";
import { inZone, type LocalDateKey } from "@alfred/assistant/time";
import { selfIdentityGrounding } from "@alfred/assistant/settings";
import { buildSystemPrompt } from "./prompt";
import {
  buildBriefingTools,
  officialWarningsRead,
  type BriefingToolName,
  type DumpedBriefing,
} from "./tools";
import { provenanceAudience, officialWarningsFallback } from "../provenance";
import { describeWarning } from "../official-warnings";
import type { OpenAskViolation } from "../open-ask-guard";

/** Daily-briefing agent. Uses the AI SDK tool loop (`generateText` + `stopWhen`) in one workflow step. */

export interface RunBriefingAgentArgs {
  userId: string;
  slot: "morning" | "evening";
  recipientFirstName: string | null;
  /** Exclusive lower bound on `documents.ingested_at`; null on the first run. */
  sinceIngestedAt: Date | null;
  /** Frozen at run start. */
  untilIngestedAt: Date;
  /** The gather's activity window. `list_activity` and `get_day_shape` read it. */
  activityWindow: ActivityWindow;
  /** Anchors the calendar tool's window. */
  briefingDate: LocalDateKey;
  /** Local day boundaries for the calendar tool. */
  timezone: IanaTimezone;
  /** For metering attribution. */
  runId: string;
  stepId: string;
  /** The verdict of each loop, from this run's gather (`verifyLoops`). */
  loops: BriefingLoop[];
  /**
   * The footprint verdict of each broadcast the gather weighed (ADR-0135 slice 2), keyed by
   * document id. `list_emails_since` merges it into its items, so the composer weighs the same
   * verdicts the morning gate saw. Absent on a run from before this field.
   */
  footprintVerdicts?: Readonly<Record<string, BriefingFootprintVerdict>> | undefined;
  /** The gather's day shape, so `get_day_shape` does not repeat the live GitHub read. */
  dayShape?: DayShape | undefined;
  /**
   * The gather's calendar read, so `list_calendar_events` and the calendar statement come from one
   * read. `null`: the gather could not read it. Absent on a run from before this field.
   */
  calendar?: BriefingGather["calendar"] | undefined;
  /**
   * The gather's official warnings. Each warning is a seed fact (`officialWarningFacts`), and
   * `list_official_warnings` gives the full details. `null`: the gather read no feed. Absent on a
   * run from before this field.
   */
  officialWarnings?: BriefingGather["official_warnings"];
  /**
   * The gather's weather read. `null`: the gather could not read it, and its statement says why.
   * Absent on a run that gathered before this field; `list_weather` then returns `not_recorded`.
   */
  weather?: BriefingGather["weather"] | undefined;
  /**
   * Connections the user must repair. The composer writes one notice per connection; the email
   * renders each notice with its repair link below the body.
   */
  brokenConnections: readonly BrokenConnection[];
  /**
   * How the gather read each input (ADR-0117 decision 1). The composer gets a fact for each entry
   * that `provenanceAudience` gives to the composer, when `COMPOSER_READS` lists the entry's input.
   * Absent on a run from before provenance.
   */
  provenance?: readonly GatherProvenance[] | undefined;
  /**
   * The read of the user's standing instructions in words, oldest first (triage slice 4a). The
   * composer weighs them; no code drops an item for one. A failed read is a seed fact, so the
   * composer does not take "no instructions" for "none read" (ADR-0117).
   */
  standingInstructions: InstructionsInWordsRead;
  /** Only on a re-prompt: earlier violations, named back verbatim so the rewrite is aimed (#1082). */
  openAskViolations?: readonly OpenAskViolation[];
  /** Only on a re-prompt: connection keys the earlier draft wrote no notice for. */
  missingConnectionNotices?: readonly string[];
}

export interface RunBriefingAgentResult {
  briefing: DumpedBriefing;
  usage: {
    inputTokens?: number | undefined;
    outputTokens?: number | undefined;
    totalTokens?: number | undefined;
  };
  modelId: string;
  steps: number;
  /** What the seed carried of the standing instructions, for the compose log line. */
  standingInstructions: StandingInstructionsSent;
  /**
   * The record of this pass (`composerRecord`): the seed, each tool call with its input, and each
   * tool result. The compose step stores it in `agent_runs.transcript`, for an audit only.
   */
  transcript: TranscriptMessage[];
}

/** The instructions that the seed carried, or the failed read that it stated. */
export type StandingInstructionsSent =
  | { readonly kind: "loaded"; readonly sent: number; readonly omitted: number }
  | { readonly kind: "read_failed" };

const MAX_STEPS = 8;

/**
 * Up to eight boss steps at medium reasoning. The value is the 600 s backstop of the metered
 * wrappers, so the deadline does not change. The workflow step has no signal to combine.
 */
const AGENT_TIMEOUT_MS = 600_000;

/** The most characters of instruction lines in the seed. Over it, the newest that fit go in. */
const STANDING_INSTRUCTION_FACTS_MAX_CHARS = 12_000;

/**
 * The user's standing instructions in words, with their dates in the user's zone. The same
 * renderer builds the triage section, so both read the same words. The composer must know which
 * inputs it lacks (ADR-0117): a failed read and the lines that the cap left out are facts too.
 */
interface StandingInstructionFacts {
  /** The seed text: the instruction lines, the cap note, or the failed read. Empty for none. */
  readonly text: string;
  readonly sent: StandingInstructionsSent;
}

function standingInstructionFacts(
  read: InstructionsInWordsRead,
  timezone: IanaTimezone,
): StandingInstructionFacts {
  if (read.kind === "read_failed") {
    return {
      text:
        `\n\nAlfred could not read the user's standing instructions for this briefing. ` +
        `So this briefing may be missing what the user asked Alfred to leave out, to include, or to word in a certain way. ` +
        `Acknowledge it in the body in one short clause. ` +
        `For example: I couldn't read your saved preferences, so this may include things you asked me to skip.`,
      sent: { kind: "read_failed" },
    };
  }

  const { section, sent, omitted } = renderInstructionsInWords({
    instructions: read.instructions,
    header:
      "The user's standing instructions, in the user's own words, oldest first. Weigh them as evidence when you choose and word items.",
    timezone,
    maxChars: STANDING_INSTRUCTION_FACTS_MAX_CHARS,
  });

  const cut =
    omitted === 0
      ? null
      : `${omitted} standing ${omitted === 1 ? "instruction is" : "instructions are"} not listed here, because the list is over its size cap. ` +
        `So the instructions here are not all that the user asked. Do not say that you followed every instruction.`;

  const lines = [section, cut].filter((line) => line !== null);

  return {
    text: lines.length === 0 ? "" : `\n\n${lines.join("\n")}`,
    sent: { kind: "loaded", sent, omitted },
  };
}

/**
 * The broken connections as facts (ADR-0100 amendment 2026-10-28, revised). The code supplies
 * what it knows; the composer decides what to tell the user, one notice per connection. The send
 * step adds the repair link and checks that every key has a notice.
 */
function brokenConnectionFacts(connections: readonly BrokenConnection[]): string {
  if (connections.length === 0) return "";

  return (
    `\n\nThese connections need the user to repair them. ` +
    `Write one entry in connectionNotices for each key below, in the briefing's voice.\n\n` +
    `${BROKEN_CONNECTION_GUIDANCE}\n` +
    `The notices render below your body, so do not repeat them in the body. ` +
    `The body must not say that nothing needs attention, or that you saw everything from these sources.\n\n` +
    connections.map(describeBrokenConnection).join("\n")
  );
}

/** One input that the composer reads, and what the user cannot see when Alfred could not read it. */
interface ComposerRead {
  /** The tool that returns the input. Typed against the bag, so a renamed tool fails `check-types`. */
  readonly tool: BriefingToolName;
  /** What a blind read hides from this briefing, as a noun phrase. */
  readonly hides: string;
}

/**
 * The inputs that the composer reads through its tools, and so the inputs that get a composer
 * fact. Warnings reach it as seed facts (`officialWarningFacts`) and through
 * `list_official_warnings`, so a warnings `fallback` (the default city) is a fact, and the same
 * weather `fallback` is a fact too, because the gather's weather read reaches the composer
 * through `list_weather`. The activity record
 * reaches it through `list_activity` (ADR-0118 slice 3), so a gap in the record is a fact. The
 * verified pull is a separate input, `deploy_status`: `list_activity` never returns its items, and
 * `get_day_shape` counts them in `activityVolume`. So a failed pull names `get_day_shape`, whose
 * volume can then be too low. A stale item left the list in the gather, and no tool returns it,
 * so a `stale` entry stays a log line (`provenanceAudience`).
 */
const COMPOSER_READS = {
  email: { tool: "list_emails_since", hides: "your new email" },
  calendar: { tool: "list_calendar_events", hides: "your meetings" },
  weather: { tool: "list_weather", hides: "the weather for your day" },
  github_merged: { tool: "get_day_shape", hides: "the work that merged on GitHub" },
  loops: {
    tool: "list_loops",
    hides: "whether your open threads still need you",
  },
  official_warnings: {
    tool: "list_official_warnings",
    hides: "official hazard warnings for your area",
  },
  integration_activity: {
    tool: "list_activity",
    hides: "what happened in your connected tools",
  },
  deploy_status: {
    tool: "get_day_shape",
    hides: "the status of your deploys, and how active the day was",
  },
} as const satisfies Record<GatherInput, ComposerRead>;

type UnavailableCause = Extract<GatherProvenance, { state: "unavailable" }>["cause"];

/**
 * What a blind input costs this briefing, for each cause. A cause the user can repair names the
 * repair, because the read stays blind until the user does it. `no_place` reaches the composer
 * only for warnings, in three cases: Alfred has no place, so it read no feed; Alfred does not know
 * the country of the place; or the place is in India and has no NDMA Sachet district. In the last
 * two cases, Alfred read only GDACS. So it says "may be missing", which is true in each case.
 */
const BLIND_COST = {
  not_connected: "So this briefing cannot see",
  needs_reauth: "Until the user signs in again, this briefing cannot see",
  scope_missing: "Until the user grants that permission, this briefing cannot see",
  not_delivered: "Until the user reconnects, this briefing cannot see",
  read_failed: "So this briefing may be missing",
  no_place: "So this briefing may be missing",
  silent: "So this briefing may be missing",
  record_incomplete: "So this briefing may be missing",
  window_clipped: "So this briefing does not show the older part of",
} as const satisfies Record<Exclude<UnavailableCause, "no_record">, string>;

/**
 * The geocoder's label of the place that a `no_place` reason names, as a sentence, or "". Code and
 * the owner wrote the reason. Open-Meteo wrote the label, so it is web text in its untrusted
 * element (docs/theory/untrusted-text.md).
 */
function geocodedPlaceFact(entry: GatherProvenance): string {
  if (entry.state !== "unavailable" || entry.cause !== "no_place") return "";

  if (entry.geocodedPlace === undefined) return "";

  return ` The geocoder matched it to ${untrustedText({ source: "web", field: "geocoded_place" }, entry.geocodedPlace)}.`;
}

/**
 * One composer fact: the tool, what Alfred knows about the read, and what it costs. Of the inputs
 * in `COMPOSER_READS`, warnings and weather state `fallback`.
 */
function composerFact(entry: GatherProvenance, read: ComposerRead): string | null {
  switch (entry.state) {
    // A live read is not a fact for the composer (`provenanceAudience`).
    case "live":
      return null;
    case "fallback":
      return `- ${read.tool}: ${entry.reason} Alfred used a default: ${entry.used}. So this briefing may be missing ${read.hides}.`;
    // `provenanceAudience` keeps a stale entry out: the tool never returns the old item.
    case "stale":
      return null;
    case "unavailable":
      // `provenanceAudience` keeps `no_record` out: it is the scope of the record, which the
      // `list_activity` description states, not a failure of this read.
      if (entry.cause === "no_record") return null;

      return `- ${read.tool}: ${entry.reason}${geocodedPlaceFact(entry)} ${BLIND_COST[entry.cause]} ${read.hides}.`;
    default:
      return assertNever(entry, "provenance state");
  }
}

/**
 * The composer's facts about how the gather read its inputs (ADR-0117 decision 2).
 * `provenanceAudience` decides which entries the composer gets, and `COMPOSER_READS` keeps the
 * inputs that the composer reads. A `not_connected` input gets a fact and no block row, so the
 * body is the only place that says it. An empty result from such an input is not evidence, so
 * the composer must not turn it into "nothing needs attention".
 */
function inputProvenanceFacts(provenance: readonly GatherProvenance[]): string {
  const lines = provenance.flatMap((entry) => {
    if (!provenanceAudience(entry).composerFact) return [];

    const fact = composerFact(entry, COMPOSER_READS[entry.input]);

    return fact === null ? [] : [fact];
  });

  if (lines.length === 0) return "";

  return (
    `\n\nAlfred did not get a full, current read of these inputs for this briefing. ` +
    `Each line names the tool, what Alfred knows, and what this briefing cannot see as a result. ` +
    `What those tools return is incomplete. ` +
    `Acknowledge each one in the body in one short clause: name the source, say what you could not read or which default you used, and say what the user cannot rely on as a result. ` +
    `Put the clause where it matters, for example where you talk about the day ahead for the calendar. ` +
    `For example: Calendar isn't connected, so I can't see your meetings. ` +
    `When a connection key above names the same source, its notice already says this below the body, so do not repeat it. ` +
    `Never say or imply that nothing needs attention, that the day is clear, that the day was quiet, or that you saw everything, on the basis of these inputs. ` +
    `Write a connection notice only for a key listed above.\n\n` +
    lines.join("\n")
  );
}

/**
 * Each selected official warning as a seed fact, so a warning leads the briefing whether or not
 * the composer calls `list_official_warnings` (ADR-0117 decision 4: a selected warning ranks
 * first). The tool gives the headline and the link. A run with no warning, or with no read, gets no
 * line here: its provenance fact says what Alfred could not read, and a missing read is not a
 * clear one.
 *
 * The place is the user's place, or the default city of the zone when the warnings `fallback`
 * names it. The feed text is clipped and parsed at the gather (`buildWarning`).
 */
function officialWarningFacts(args: {
  officialWarnings: BriefingGather["official_warnings"];
  provenance: readonly GatherProvenance[];
  timezone: IanaTimezone;
}): string {
  const read = officialWarningsRead(args.officialWarnings);

  if (read.status !== "read" || read.items.length === 0) return "";

  const fallback = officialWarningsFallback(args.provenance);

  const place =
    fallback === undefined
      ? "the user's place"
      : `${fallback.used}, the default city for the user's time zone. It is not a place that the user gave, so name ${fallback.used} with the warning`;

  const zone = inZone(args.timezone);

  return (
    `\n\nThese official hazard warnings cover ${place}. ` +
    `A geometry or district match selected each one, not a model. ` +
    `They are something wrong or at risk, and they rank first: lead the body with them, most severe first, in this order. ` +
    `For each one, name the issuer and what it warns of, and keep its severity word. ` +
    `Do not add advice that the warning does not give, and do not soften or inflate its severity. ` +
    `Call list_official_warnings only if you need a headline or a link.\n\n` +
    read.items
      .map((warning) => `- ${describeWarning(warning, zone)}, in the user's time zone.`)
      .join("\n")
  );
}

/**
 * The time of this briefing, in the user's zone. Every local time that a tool gives
 * (`receivedAtLocal`, `occurredAtLocal`) has the same form, so the composer can say "last evening"
 * or "this morning" against it. The instant is the frozen end of the gather window, not the clock
 * at compose time, so a re-prompt pass states the same time. It is in the seed, not the system
 * prompt, so the system prompt stays the same for each run.
 */
function currentTimeFact(args: {
  at: Date;
  timezone: IanaTimezone;
  briefingDate: LocalDateKey;
}): string {
  return (
    `\n\nIt is now ${inZone(args.timezone).format(args.at)} in the user's time zone (${args.timezone}). ` +
    `This briefing is for ${args.briefingDate}. ` +
    `Name each day and time against this time, not against the time of an item.`
  );
}

/**
 * The CI state of each branch whose suites changed in the window, as a seed fact (ADR-0122,
 * amendment 2026-12-05). A CI failure mail is the only other CI input, and GitHub sends no mail
 * when a rerun passes. So without this line the composer can only repeat the failure.
 */
function ciTargetFacts(dayShape: DayShape | undefined, timezone: IanaTimezone): string {
  const targets = dayShape?.ciTargets ?? [];

  if (targets.length === 0) return "";

  const zone = inZone(timezone);

  const lines = targets.map((t) => {
    const outcome =
      t.failed === 0
        ? `all ${t.passed} finished check ${t.passed === 1 ? "suite" : "suites"} passed`
        : `${t.failed} of ${t.passed + t.failed} finished check suites failed`;

    // A branch name is whatever the pusher typed, so it is GitHub text, not code text.
    const branch = untrustedText({ source: "integration", field: "ci_branch" }, t.target);

    return `- ${branch}, newest commit ${t.headSha.slice(0, 7)}: ${outcome}. The newest finished at ${zone.format(new Date(t.lastFinishedAt))}.`;
  });

  return (
    `\n\nThe current CI state of each GitHub branch whose checks changed in this briefing's window, from GitHub's own events. ` +
    `It counts the finished check suites of the newest commit on the branch: one suite for each workflow, such as CI and a deploy. ` +
    `A suite that still runs is not counted. ` +
    `A branch where every suite passed is not news by itself: use its line only to judge a failure mail about it. ` +
    `A failure mail about the same branch reports an earlier event when its time is before the time here. ` +
    `When every suite passed, the failure is not the current state: if you mention it, say that a later run passed. ` +
    `When a suite failed, the lines do not say which workflow it was. Take that from the failure mail.\n\n` +
    lines.join("\n")
  );
}

/** Re-prompt text for keys the earlier draft wrote no notice for. */
function connectionNoticeCorrection(missing: readonly string[]): string {
  if (missing.length === 0) return "";

  return (
    `\n\nYour previous draft wrote no connectionNotices entry for these keys: ${missing.join(", ")}. ` +
    `Write one for each key this time.`
  );
}

/** The inputs of the composer seed. The eval harness builds the same seed from fixtures. */
export type BriefingSeedArgs = Pick<
  RunBriefingAgentArgs,
  | "slot"
  | "recipientFirstName"
  | "untilIngestedAt"
  | "briefingDate"
  | "timezone"
  | "dayShape"
  | "officialWarnings"
  | "brokenConnections"
  | "provenance"
  | "standingInstructions"
  | "openAskViolations"
  | "missingConnectionNotices"
>;

/** The composer seed, and what it carried of the standing instructions. */
export interface BriefingSeed {
  readonly seed: ModelMessage[];
  readonly standingInstructions: StandingInstructionsSent;
}

/**
 * The composer seed: the request and every fact that code states to the composer. One builder,
 * so the briefing evals grade the seed that production sends (harness decision 20).
 */
export function buildBriefingSeed(args: BriefingSeedArgs): BriefingSeed {
  const instructionFacts = standingInstructionFacts(args.standingInstructions, args.timezone);

  return {
    seed: [
      {
        role: "user",
        content:
          `Compose the ${args.slot} briefing for ${args.recipientFirstName ?? "the user"}. ` +
          `Start by reading list_prior_briefings, then list_emails_since and list_loops. ` +
          `Apply the three honest loop-state tiers, then end with dump_briefing.` +
          currentTimeFact({
            at: args.untilIngestedAt,
            timezone: args.timezone,
            briefingDate: args.briefingDate,
          }) +
          ciTargetFacts(args.dayShape, args.timezone) +
          officialWarningFacts({
            officialWarnings: args.officialWarnings,
            provenance: args.provenance ?? [],
            timezone: args.timezone,
          }) +
          brokenConnectionFacts(args.brokenConnections) +
          instructionFacts.text +
          // No list is a gather from before this build. It states nothing, so it adds no fact.
          inputProvenanceFacts(args.provenance ?? []) +
          openAskCorrection(args.openAskViolations ?? []) +
          connectionNoticeCorrection(args.missingConnectionNotices ?? []),
      },
    ],
    standingInstructions: instructionFacts.sent,
  };
}

export async function runBriefingAgent(
  args: RunBriefingAgentArgs,
): Promise<RunBriefingAgentResult> {
  const system = buildSystemPrompt({
    slot: args.slot,
    recipientFirstName: args.recipientFirstName,
    selfIdentity: selfIdentityGrounding(),
  });

  const bag = buildBriefingTools({
    userId: args.userId,
    slot: args.slot,
    sinceIngestedAt: args.sinceIngestedAt,
    untilIngestedAt: args.untilIngestedAt,
    activityWindow: args.activityWindow,
    briefingDate: args.briefingDate,
    timezone: args.timezone,
    loops: args.loops,
    footprintVerdicts: args.footprintVerdicts,
    dayShape: args.dayShape,
    calendar: args.calendar,
    officialWarnings: args.officialWarnings,
    weather: args.weather,
  });

  const { seed, standingInstructions } = buildBriefingSeed(args);

  const result = await meteredGenerateText(
    {
      model: route("boss").model(),
      instructions: system,
      messages: seed,
      tools: bag.tools,
      // If `dump_briefing` is not reached in this budget, fail rather than burn tokens.
      stopWhen: isStepCount(MAX_STEPS),
      abortSignal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
    },
    {
      // `briefing` is the cost bucket (ADR-0041), not the call shape. Langfuse tags
      // (`call_kind:llm`, `cost_kind:briefing`) split both back out.
      kind: "briefing",
      role: "briefing",
      userId: args.userId,
      runId: args.runId,
      stepId: args.stepId,
      name: `agent:daily-briefing:${args.slot}`,
    },
  );

  const briefing = bag.getDumped();

  if (!briefing) {
    throw new Error(
      `[briefing-agent] loop ended without dump_briefing call. ` +
        `finishReason=${result.finishReason} steps=${result.steps.length}`,
    );
  }

  return {
    briefing,
    usage: {
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      totalTokens: result.usage.totalTokens,
    },
    // The leg that wrote the briefing: the step whose `dump_briefing` tool call actually ran.
    // A trailing wrap-up step starts on the primary again, so `finalStep`
    // would name a leg that did not produce the stored prose.
    modelId: modelIdOfDumpStep(result.steps),
    steps: result.steps.length,
    standingInstructions,
    // The messages of every step, not only of the final step.
    transcript: composerRecord(seed, result.responseMessages),
  };
}

type AssistantPart = Exclude<
  Extract<ModelMessage, { role: "assistant" }>["content"],
  string
>[number];

type ToolPart = Extract<ModelMessage, { role: "tool" }>["content"][number];

type ToolOutput = Extract<ToolPart, { type: "tool-result" }>["output"];

/**
 * The record of one compose pass: the seed, then the model's text, reasoning text, and tool calls
 * with their input, then each tool result. The `dump_briefing` call input is the final dump.
 * The record keeps no provider options, so no reasoning signature or encrypted reasoning goes to
 * the row. A reasoning part with no text has nothing to read, so the record drops it.
 */
function composerRecord(
  seed: readonly ModelMessage[],
  messages: readonly ModelMessage[],
): TranscriptMessage[] {
  return [...seed, ...messages.flatMap(recordedMessage)];
}

function recordedMessage(message: ModelMessage): TranscriptMessage[] {
  switch (message.role) {
    case "system":
    case "user":
      return [message];
    case "assistant": {
      if (!Array.isArray(message.content)) return [message];

      const content = message.content.flatMap(recordedAssistantPart);

      return content.length === 0 ? [] : [{ role: "assistant", content }];
    }

    case "tool": {
      const content = message.content.flatMap((part): ToolPart[] =>
        part.type === "tool-result"
          ? [
              {
                type: "tool-result",
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                output: recordedOutput(part.output),
              },
            ]
          : [],
      );

      return content.length === 0 ? [] : [{ role: "tool", content }];
    }

    default:
      return assertNever(message, "briefing response message");
  }
}

function recordedAssistantPart(part: AssistantPart): AssistantPart[] {
  switch (part.type) {
    case "text":
      return [{ type: "text", text: part.text }];
    case "reasoning":
      return part.text === "" ? [] : [{ type: "reasoning", text: part.text }];
    case "tool-call":
      return [
        {
          type: "tool-call",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: part.input,
        },
      ];
    // The briefing tools make no file, no approval, and no result that the provider runs.
    case "custom":
    case "file":
    case "reasoning-file":
    case "tool-approval-request":
    case "tool-result":
      return [];
    default:
      return assertNever(part, "briefing assistant part");
  }
}

/**
 * A tool result under the one size rule (`boundForModel`), with its truncation note beside it, so
 * a large `list_emails_since` result cannot make the row large. The value goes through a JSON
 * round trip, which is what the jsonb column stores. A cut text result becomes JSON, because the
 * note needs a field.
 */
function recordedOutput(output: ToolOutput): ToolOutput {
  switch (output.type) {
    case "execution-denied":
      return output.reason === undefined
        ? { type: output.type }
        : { type: output.type, reason: output.reason };
    case "text":
    case "error-text": {
      const bounded = boundForModel(output.value);

      return bounded.truncation === undefined
        ? { type: output.type, value: output.value }
        : {
            type: output.type === "text" ? "json" : "error-json",
            value: withTruncationNote(bounded),
          };
    }

    case "json":
    case "content":
      return { type: "json", value: withTruncationNote(boundForModel(toJsonValue(output.value))) };
    case "error-json":
      return {
        type: "error-json",
        value: withTruncationNote(boundForModel(toJsonValue(output.value))),
      };
    default:
      return assertNever(output, "briefing tool output");
  }
}

/** A cut record carries its note as a field. Any other value goes under `value`, so the note stays. */
function withTruncationNote({ value, truncation }: BoundedResult): JsonValue {
  if (truncation === undefined) return value;

  return isJsonObject(value)
    ? toJsonValue({ ...value, truncation })
    : toJsonValue({ value, truncation });
}

/**
 * The serving leg of the step whose `dump_briefing` tool call actually ran. A
 * `tool-result` part exists only when `execute` returned, and a successful
 * `execute` is the only writer of the stored briefing, so the last step with
 * that result is the step that wrote it. `toolCalls` would also match a
 * rejected or throwing call that wrote nothing. The caller already threw when
 * no dump happened, so this is always found.
 */
function modelIdOfDumpStep(
  steps: readonly {
    toolResults: readonly { toolName: string }[];
    response: { modelId: string };
  }[],
): string {
  const step = steps.findLast((s) => s.toolResults.some((r) => r.toolName === "dump_briefing"));

  if (!step) {
    throw new Error(
      `[briefing-agent] loop ended without dump_briefing call. steps=${steps.length}`,
    );
  }

  return step.response.modelId;
}

/**
 * One finding of the guard, as the composer reads it. The object title is GitHub text, and the
 * sentence is the composer's own draft, which it wrote after it read mail. So both are in their
 * untrusted elements (docs/theory/untrusted-text.md). The log line uses `describeOpenAskViolation`.
 */
function openAskViolationFact(violation: OpenAskViolation): string {
  const object = violation.objectTitle
    ? `${violation.objectUrl} (${untrustedText({ source: "integration", field: "object_title" }, violation.objectTitle)})`
    : violation.objectUrl;

  return (
    `${object} is ${violation.stateCategory}, but ${violation.field} ` +
    `says "${violation.marker}" in: ${untrustedText({ source: "model", field: "draft_sentence" }, violation.sentence)}`
  );
}

/** The re-prompt text built from the guard's findings. One extra compose before the guard drops sentences. */
function openAskCorrection(violations: readonly OpenAskViolation[]): string {
  if (violations.length === 0) return "";

  const lines = violations.map((violation) => `- ${openAskViolationFact(violation)}`).join("\n");

  return (
    `\n\nYour previous draft was rejected. The object-state projection proves each object below is closed, ` +
    `and your draft still framed it as work the user owes:\n${lines}\n` +
    `Rewrite the briefing. Keep each closed object only in the past-tense closed-today recap that the loop-state tiers require. ` +
    `Never ask the user to review, approve, merge, or follow up on it.`
  );
}
