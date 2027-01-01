import {
  meteredGenerateText,
  untrustedText,
  type ModelMessage,
  type TranscriptMessage,
} from "@alfred/ai";
import {
  assertNever,
  INTEGRATIONS,
  boundForModel,
  isJsonObject,
  toJsonValue,
  type BoundedResult,
  type CancellationFence,
  type JsonValue,
  type ToolName,
  type BriefingFootprintVerdict,
  type BriefingGather,
  type BriefingLoop,
  type CalendarContribution,
  type DayShape,
  type DeploymentStatus,
  type GatherInput,
  type GatherProvenance,
  type IanaTimezone,
  type OfficialWarning,
  type WeatherContribution,
  mergeConnectNudges,
  type ChatConnectNudge,
} from "@alfred/contracts";
import {
  BROKEN_CONNECTION_GUIDANCE,
  describeBrokenConnection,
  type ActivityWindow,
  type BrokenConnection,
} from "@alfred/assistant/connections";
import {
  readKnownActs,
  renderInstructionsInWords,
  type InstructionsInWordsRead,
  type KnownAct,
  type KnownActsRead,
  readUserNoteGrounding,
} from "@alfred/assistant/knowledge";
import {
  addDays,
  formatDay,
  inZone,
  isLocalDateKey,
  type LocalDateKey,
  type ZoneClock,
} from "@alfred/assistant/time";
import { selfIdentityGrounding } from "@alfred/assistant/settings";
import { draftBriefing } from "./draft";
import { BRIEFING_EVIDENCE_TASK, buildSystemPrompt } from "./prompt";
import { buildBriefingTools, type BriefingToolName, type DumpedBriefing } from "./tools";
import { gatherCalendarContribution, gatherDayShape } from "../gather";
import { provenanceAudience, officialWarningsFallback } from "../provenance";
import { describeWarning } from "../official-warnings";
import type { AskStanding } from "../ask-mentions";
import { calendarEvidenceKey, deployEvidenceKey } from "../ask-store";
import type { OpenAskViolation } from "../open-ask-guard";

/** Daily-briefing agent: the request, the tools, and the two model passes, in one workflow step. */

export interface RunBriefingAgentArgs {
  userId: string;
  slot: "morning" | "evening";
  recipientFirstName: string | null;
  /** Exclusive lower bound on `documents.ingested_at`; null on the first run. */
  sinceIngestedAt: Date | null;
  /** Frozen at run start. */
  untilIngestedAt: Date;
  /** The gather's activity window. `alfred.activity.list` reads it. */
  activityWindow: ActivityWindow;
  /** The day that the briefing is for. */
  briefingDate: LocalDateKey;
  /** The user's zone, for every local time of the request and the tools. */
  timezone: IanaTimezone;
  /** For metering attribution. */
  runId: string;
  stepId: string;
  attempt: number;
  fence: CancellationFence;
  /** The verdict of each loop, from this run's gather (`verifyLoops`). */
  loops: BriefingLoop[];
  /**
   * The footprint verdict of each broadcast the gather weighed (ADR-0135 slice 2), keyed by
   * document id. `list_emails_since` merges it into its items, so the composer weighs the same
   * verdicts the morning gate saw. Absent on a run from before this field.
   */
  footprintVerdicts?: Readonly<Record<string, BriefingFootprintVerdict>> | undefined;
  /**
   * The gather's day shape. The briefing request states it (`dayShapeFacts`). Absent on a run from
   * before this field: compose computes it again (`withEarlierGatherReads`).
   */
  dayShape?: DayShape | undefined;
  /**
   * The gather's calendar read. The briefing request states it (`calendarFacts`), so the events and
   * the calendar statement come from one read. `null`: the gather could not read it. Absent on a
   * run from before this field: compose reads the calendar again (`withEarlierGatherReads`).
   */
  calendar?: BriefingGather["calendar"] | undefined;
  /**
   * The gather's official warnings. Each warning is a seed fact (`officialWarningFacts`). `null`:
   * the gather read no feed. Absent on a run from before this field.
   */
  officialWarnings?: BriefingGather["official_warnings"];
  /**
   * The gather's weather read. The briefing request states it (`weatherFacts`). `null`: the gather
   * could not read it, and its statement says why. Absent on a run that gathered before this
   * field: the request states nothing about the weather.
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
  /** The asks that earlier briefings named (ADR-0139 decision 10). The request lists them. */
  askStandings: readonly AskStanding[];
  /**
   * The acts that Alfred has its own record of, for a notice in this window (triage.md, "Known
   * acts"). Absent: the request states none.
   */
  knownActs?: KnownActsRead | undefined;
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
  /**
   * The repairs that this compose's own reads reported (ADR-0138): one typed repair per target
   * and need. The briefing keeps the repair on its input row (harness.md decision 30), so the
   * send step builds the account's row from it and the email shows the button.
   */
  repairs: ChatConnectNudge[];
}

/** The instructions that the seed carried, or the failed read that it stated. */
export type StandingInstructionsSent =
  | { readonly kind: "loaded"; readonly sent: number; readonly omitted: number }
  | { readonly kind: "read_failed" };

/**
 * The deadline of each pass. The workflow step has no signal to combine. The gather pass has the
 * 600 s backstop of the metered wrappers. The write pass took 47 s at most in the replays of
 * 2027-01-01, and its failure costs only the better text, so it must not hold the briefing.
 */
const PASS_TIMEOUT_MS = { gather: 600_000, write: 240_000 } as const;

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

/**
 * A part of the briefing request that states a gather read (run-surface.md decision 19). Each fact
 * function below starts its part with this name, so a composer fact can point at it.
 */
type BriefingRequestPart =
  | "the calendar"
  | "the weather"
  | "the official warnings"
  | "the day shape";

/** One input that the composer reads, and what the user cannot see when Alfred could not read it. */
interface ComposerRead {
  /**
   * Where the composer reads the input: a local tool, shared read or request fact.
   * A renamed tool or part fails `check-types`.
   */
  readonly read: BriefingToolName | ToolName | BriefingRequestPart;
  /** What a blind read hides from this briefing, as a noun phrase. */
  readonly hides: string;
  /**
   * Little depends on the input, so a failed read gets a few words at most (product-flow.md §4.1
   * rule 6). Absent: the composer judges what the blind read puts at risk.
   */
  readonly minor?: true;
}

/**
 * The inputs that the composer reads, through its tools or in the briefing request, and so the
 * inputs that get a composer fact. Warnings and weather are parts of the request, so a warnings
 * `fallback` (the default city) is a fact, and the same weather `fallback` is a fact too. The
 * activity record reaches the composer through `alfred.activity.list` (ADR-0118 slice 3), so a gap in
 * the record is a fact. The verified pull is a separate input, `deploy_status`: `alfred.activity.list`
 * never returns its items. The day shape counts them in `activityVolume`, and it states each target
 * that fails or recovered (`deployFacts`). So a failed pull names the day shape, which can then be
 * incomplete. A `stale` entry stays a log line (`provenanceAudience`).
 */
const COMPOSER_READS = {
  email: { read: "list_emails_since", hides: "your new email" },
  calendar: { read: "the calendar", hides: "your meetings" },
  weather: { read: "the weather", hides: "the weather for your day", minor: true },
  github_merged: { read: "the day shape", hides: "the work that merged on GitHub" },
  loops: {
    read: "list_loops",
    hides: "whether your open threads still need you",
  },
  official_warnings: {
    read: "the official warnings",
    hides: "official hazard warnings for your area",
    minor: true,
  },
  integration_activity: {
    read: "alfred.activity.list",
    hides: "what happened in your connected tools",
  },
  deploy_status: {
    read: "the day shape",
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
  needs_reauth: "Until the user signs in to that account again, this briefing may be missing",
  scope_missing: "Until the user grants that permission, this briefing may be missing",
  not_delivered: "Until the user reconnects, this briefing cannot see",
  read_failed: "So this briefing may be missing",
  no_place: "So this briefing may be missing",
  silent: "So this briefing may be missing",
  truncated: "So this briefing may be missing",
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
 * One composer fact: the tool or the request part, what Alfred knows about the read, and what it
 * costs. Of the inputs
 * in `COMPOSER_READS`, warnings and weather state `fallback`.
 */
function composerFact(entry: GatherProvenance, read: ComposerRead): string | null {
  switch (entry.state) {
    // A live read is not a fact for the composer (`provenanceAudience`).
    case "live":
      return null;
    case "fallback":
      return `- ${read.read}: ${entry.reason} Alfred used a default: ${entry.used}. So this briefing may be missing ${read.hides}.`;
    // `provenanceAudience` keeps a stale entry out: the tool never returns the old item.
    case "stale":
      return null;
    case "unavailable":
      // `provenanceAudience` keeps `no_record` out: it is the scope of the record, which the
      // `alfred.activity.list` description states, not a failure of this read.
      if (entry.cause === "no_record") return null;

      return `- ${read.read}: ${entry.reason}${geocodedPlaceFact(entry)} ${BLIND_COST[entry.cause]} ${read.hides}.`;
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
  const facts = provenance.flatMap((entry) => {
    if (!provenanceAudience(entry).composerFact) return [];
    const read: ComposerRead = COMPOSER_READS[entry.input];
    const fact = composerFact(entry, read);

    return fact === null ? [] : [{ fact, minor: read.minor === true }];
  });

  const part = (minor: boolean, rule: string) => {
    const lines = facts.filter((f) => f.minor === minor).map((f) => f.fact);

    return lines.length === 0 ? "" : `\n\n${rule}\n\n${lines.join("\n")}`;
  };

  return (
    part(
      false,
      `Alfred did not get a full, current read of these inputs. Try to fill each gap with a fresh read, and cite it. ` +
        `For a gap that stays, judge what it hides today. When money, a deadline, safety, or a person who waits can be in it, say in one sentence what the user cannot rely on, and suggest what to do instead. When it changes nothing for the user today, leave it out. ` +
        `When a connection key above names the same source, its notice already says this below the body, so do not repeat it. ` +
        `Never say or imply that nothing needs attention, that the day is clear or quiet, or that you saw everything, on the basis of these inputs. ` +
        `Write a connection notice only for a key listed above.`,
    ) +
    part(
      true,
      `Alfred did not get a full, current read of these inputs, and little depends on them. Try a fresh read one time. ` +
        `For a gap that stays, use at most eight words at the end of the weather paragraph, for example "The official alerts didn't load." With no weather paragraph, leave it out. ` +
        `Never say that there is no warning.`,
    )
  );
}

/** One warning of a feed: the details of `describeWarning`, then its headline and its link. */
function warningLine(warning: OfficialWarning, zone: ZoneClock): string {
  const feedText = (field: string, text: string) =>
    untrustedText({ source: "web", field: `warning_${field}` }, text);

  const link = warning.url === undefined ? "" : ` Link: ${feedText("url", warning.url)}.`;

  return `- ${describeWarning(warning, zone)}, in the user's time zone. Headline: ${feedText("headline", warning.headline)}.${link}`;
}

/**
 * Each selected official warning as a seed fact, with its headline and its link (ADR-0117 decision
 * 4: a selected warning ranks first; run-surface.md decision 19: the request states what the
 * gather read). A run with no warning, or with no read, gets no line here: its provenance fact
 * says what Alfred could not read, and a missing read is not a clear one. A read that found no
 * warning is not news, so it gets no line either.
 *
 * The place is the user's place, or the default city of the zone when the warnings `fallback`
 * names it. The feed text is clipped and parsed at the gather (`buildWarning`).
 */
function officialWarningFacts(args: {
  officialWarnings: BriefingGather["official_warnings"];
  provenance: readonly GatherProvenance[];
  timezone: IanaTimezone;
}): string {
  const items = args.officialWarnings?.items ?? [];

  if (items.length === 0) return "";

  const fallback = officialWarningsFallback(args.provenance);

  const place =
    fallback === undefined
      ? "the user's place"
      : `${fallback.used}, the default city for the user's time zone. It is not a place that the user gave, so name ${fallback.used} with the warning`;

  const zone = inZone(args.timezone);

  return (
    `\n\nThe official warnings: these official hazard warnings cover ${place}. ` +
    `A geometry or district match selected each one, not a model. ` +
    `They rank first: lead the body with them, most severe first, in this order. ` +
    `Give each one a short sentence with its issuer, what it warns of, and its severity word. ` +
    `Do not add advice that the warning does not give, and do not soften or inflate its severity.\n\n` +
    items.map((warning) => warningLine(warning, zone)).join("\n")
  );
}

/**
 * The gather's weather read as a seed fact (run-surface.md decision 19). The numbers come from
 * Open-Meteo, and code wrote each description from its weather code. A failed read (`null`) gets
 * its provenance fact instead, and a run from before the field (absent) states nothing.
 */
function weatherFacts(weather: WeatherContribution | null | undefined): string {
  if (weather === null || weather === undefined) return "";

  const { current, forecast } = weather;

  const daily = [
    forecast.highC === null ? null : `high ${forecast.highC}°C`,
    forecast.lowC === null ? null : `low ${forecast.lowC}°C`,
    forecast.precipitationMm === null ? null : `${forecast.precipitationMm} mm of precipitation`,
    forecast.description,
  ].filter((field) => field !== null);

  return (
    `\n\nThe weather: the forecast that this briefing's gather read for the briefing day, for the place that this request names ` +
    `(the user's place, or the default city for the user's time zone when a line below says so). ` +
    `Now: ${current.temperatureC}°C, feels like ${current.apparentTemperatureC}°C, ${current.description}. ` +
    (daily.length ? `The day: ${daily.join(", ")}. ` : "") +
    `Say it only when it changes the user's day, in one or two short sentences in a last paragraph of its own. ` +
    `Never change these numbers, and never take the weather from a prior briefing.`
  );
}

/**
 * When one calendar event happens, in the user's zone. Google gives an all-day event as dates, and
 * its end date is the day after its last day. Any other value is a time with an offset.
 */
function eventWhen(event: CalendarContribution["events"][number], zone: ZoneClock): string {
  if (isLocalDateKey(event.start)) {
    const last = isLocalDateKey(event.end) ? addDays(event.end, -1) : event.start;

    return last <= event.start
      ? `all day on ${formatDay(event.start, "long")}`
      : `all day from ${formatDay(event.start, "long")} to ${formatDay(last, "long")}`;
  }

  return `from ${eventTime(event.start, zone)} to ${eventTime(event.end, zone)}`;
}

/** A time of an event in the user's zone. A value that is not a time stays Google text. */
function eventTime(value: string, zone: ZoneClock): string {
  const at = new Date(value);

  return Number.isNaN(at.getTime())
    ? untrustedText({ source: "integration", field: "calendar_time" }, value)
    : zone.format(at);
}

/**
 * The gather's calendar read as a seed fact (run-surface.md decision 19), so the events and the
 * calendar statement of the provenance come from one read. A failed read (`null`) gets its
 * provenance fact instead, and a run from before the field (absent) states nothing. The title,
 * the attendees, and the location are calendar text, so each one is in its untrusted element.
 */
function calendarFacts(
  calendar: BriefingGather["calendar"] | undefined,
  timezone: IanaTimezone,
): string {
  if (calendar === null || calendar === undefined) return "";

  if (calendar.events.length === 0) {
    return (
      `\n\nThe calendar: this briefing's gather read the user's calendar for the briefing window and found no events. ` +
      `That is not proof of a clear day, and it is not news: say nothing about the calendar.`
    );
  }

  const zone = inZone(timezone);

  const calendarText = (field: string, text: string) =>
    untrustedText({ source: "integration", field: `calendar_${field}` }, text);

  const lines = calendar.events.map((event) => {
    const attendees =
      event.attendees.length === 0
        ? ""
        : ` Attendees: ${event.attendees.map((attendee) => calendarText("attendee", attendee)).join(", ")}.`;

    const location =
      event.location === undefined ? "" : ` Location: ${calendarText("location", event.location)}.`;

    return `- ${calendarText("title", event.title)}, ${eventWhen(event, zone)}.${attendees}${location} Evidence key: ${calendarEvidenceKey(event)}.`;
  });

  return (
    `\n\nThe calendar: the user's calendar events in the briefing window, from this briefing's gather, in the user's time zone. ` +
    `The morning window is today and tomorrow. The evening window is the rest of today and tomorrow. ` +
    `Anchor the day on what is scheduled. This list is not proof that the day has no other plans.\n\n` +
    lines.join("\n")
  );
}

/**
 * How active the briefing window was, and what shipped, as a seed fact (run-surface.md §3: the day
 * shape is a fact of the request, not a tool). The gather computed it from the activity of the
 * connected tools. A shipped title and its link are GitHub text, so each one is in its untrusted
 * element. The email-demand fields steer the morning gate, not the prose, so they stay out.
 */
function dayShapeFacts(dayShape: DayShape | undefined): string {
  if (dayShape === undefined) return "";

  const shippedText = (field: string, text: string) =>
    untrustedText({ source: "integration", field: `shipped_${field}` }, text);

  const shipped = dayShape.shipped.map(
    (item) =>
      `- ${shippedText("title", item.title)}${item.url === undefined ? "" : ` ${shippedText("url", item.url)}`}`,
  );

  const total =
    dayShape.shippedTotal !== undefined && dayShape.shippedTotal > dayShape.shipped.length
      ? ` The window holds ${dayShape.shippedTotal} merges in all, and this list holds only the newest.`
      : "";

  const shippedPart =
    shipped.length === 0
      ? `The list of shipped work is empty.`
      : `The list below is the work that shipped in the window, and it is the source of what merged. It carries no time, so it never tells you when work shipped.${total}\n\n${shipped.join("\n")}`;

  return (
    `\n\nThe day shape: how active this briefing's window was, from the activity of the connected tools. ` +
    `The activity volume is ${dayShape.activityVolume}. ` +
    `Never call the day quiet or slow unless the volume is quiet. ` +
    shippedPart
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
    `When every suite passed, the failure is over: leave it out. ` +
    `When a suite failed, the lines do not say which workflow it was. Take that from the failure mail.\n\n` +
    lines.join("\n")
  );
}

/** `pending` covers a queued build too, so it does not say that a build runs. */
const DEPLOY_STATUS_TEXT = {
  success: "that the latest deployment succeeded.",
  failure: "that the latest deployment failed.",
  pending: "that the latest deployment is pending.",
} as const satisfies Record<DeploymentStatus, string>;

/**
 * The deploy targets that fail or that recovered, as a seed fact. The composer judges the
 * importance from how long the failure lasted and what it touches (owner, 2026-12-25).
 */
function deployFacts(dayShape: DayShape | undefined, timezone: IanaTimezone): string {
  const deploys = dayShape?.deploys ?? [];

  if (deploys.length === 0) return "";

  const zone = inZone(timezone);
  const at = (instant: string) => zone.format(new Date(instant));

  // The name, the environment and the status word are provider text.
  const deployText = (field: string, text: string) =>
    untrustedText({ source: "integration", field }, text);

  const blocks = deploys.map((d) => {
    const environment =
      d.environment === null
        ? ""
        : `, environment ${deployText("deploy_environment", d.environment)}`;

    const failures = d.failures.map((f) => {
      const word =
        f.providerStatus === null
          ? ""
          : ` with the status ${deployText("deploy_status", f.providerStatus)}`;

      const created =
        f.createdAt === null || f.createdAt === d.attemptCreatedAt
          ? ""
          : ` That deployment was created at ${at(f.createdAt)}.`;

      const end =
        f.outcome === "open"
          ? `No check has shown a success since.`
          : f.recoveredAt === null
            ? `A later deployment succeeded. The checks do not show when.`
            : `It recovered: a check at ${at(f.recoveredAt)} showed a success.`;

      return `  - First seen as failed at ${at(f.firstSeenAt)}${word}.${created} ${end}`;
    });

    const latestCreated =
      d.attemptCreatedAt == null
        ? " No check gave the creation time of the latest deployment."
        : ` The latest deployment was created at ${at(d.attemptCreatedAt)}.`;

    const omitted = d.failuresTotal - d.failures.length;

    return [
      `- ${INTEGRATIONS[d.provider].displayName} deploy ${deployText("deploy_name", d.name)}${environment}. The last check, at ${at(d.checkedAt)}, showed ${DEPLOY_STATUS_TEXT[d.status]}${latestCreated} Evidence key: ${deployEvidenceKey(d)}.`,
      ...failures,
      ...(omitted > 0 ? [`  - ${omitted} earlier failures in this window are not listed.`] : []),
      ...(d.historyComplete
        ? []
        : [
            `  - A part of the earlier checks is not readable. The first failure can be older, and one can be missing.`,
          ]),
    ].join("\n");
  });

  const omittedTargets = (dayShape?.deploysTotal ?? deploys.length) - deploys.length;

  return (
    `\n\nThe deploys that fail, or that recovered in this briefing's window, from the checks that Alfred made with the deploy provider. ` +
    `Judge each one by its impact on the user: what it serves (production, or only a preview of a branch) and how long it failed. ` +
    `A deploy that recovered is not worth a mention, unless it failed for long or it hit something that people use. ` +
    `A production deploy that failed recently is at risk. An old preview that nobody works on is not. ` +
    `The creation time of the latest deployment gives the age of its state. When it was created weeks or months ago, no one deployed since, so its failure is old and is not news. ` +
    `An old failure never leads the briefing and never takes the subject. Leave it out, or give it one clause that says when that deployment was created. ` +
    `The one exception is an open failure with the provider status CRASHED: that deployment ran first, possibly for months, and then stopped. Only for that status, the first check that saw it gives the age, so a crash that a check first saw recently is news. For each other status, the creation time decides, also when the first check is recent. ` +
    `The first check that saw a failure is when Alfred first looked, not when the failure began. Never say that a deploy fails since that check. ` +
    `When a deploy is not worth a mention, do not name it, and do not say that you left it out. ` +
    `A failed deployment does not prove that the service is down: the deployment before it can still serve. A crashed one ran and then stopped. ` +
    `Say what happened to the deployment. Do not say that users lost the service, unless another input shows it. ` +
    `Two deploys can have almost the same name, so match a failure mail to a deploy by the project, the service or branch, and the environment. ` +
    `The times are those of the checks. The provider does not say when a deploy failed, so never give an exact failure time or an exact length.` +
    (omittedTargets > 0
      ? ` ${omittedTargets} more deploys fail or recovered, and this list does not show them.`
      : "") +
    `\n\n` +
    blocks.join("\n")
  );
}

/** The most quiet items in the request. The check of the draft still reads the full record. */
const QUIET_ASKS_SHOWN_MAX = 80;

/** The most evidence keys that the request states for one item, newest last. */
const ASK_EVIDENCE_SHOWN_MAX = 10;

/** When a briefing last named the ask, so the quiet items that the user heard last stay in the list. */
function lastNamedAt({ ask }: AskStanding): number {
  return Math.max(0, ...ask.mentions.map((mention) => mention.at.getTime()));
}

/**
 * What earlier briefings already told the user, as seed facts. Code decides which items may come
 * back; the composer needs the others only to know a new mail about one. The summary is model
 * text about outside text, so it is in its untrusted element. An evidence key is an id or a hash.
 */
function toldAskFacts(standings: readonly AskStanding[]): string {
  const line = ({ ask }: AskStanding) => {
    const deadline = ask.deadline === null ? "" : ` Deadline: ${ask.deadline.date}.`;
    const summary = untrustedText({ source: "model", field: "item_summary" }, ask.summary);

    return `- ${ask.id}: ${summary}.${deadline} Evidence so far: ${ask.evidence.slice(-ASK_EVIDENCE_SHOWN_MAX).join(", ")}.`;
  };

  const due = standings.filter((standing) => standing.reminderDue);

  const quiet = standings
    .filter((standing) => !standing.reminderDue)
    .toSorted((a, b) => lastNamedAt(b) - lastNamedAt(a) || a.ask.id.localeCompare(b.ask.id))
    .slice(0, QUIET_ASKS_SHOWN_MAX);

  const part = (header: string, items: readonly AskStanding[]) =>
    items.length === 0 ? "" : `\n\n${header}\n\n${items.map(line).join("\n")}`;

  return (
    part(
      "A reminder can go out now for these items. This is the last time that a briefing names one without new evidence. " +
        "First look for evidence that the matter ended. If it ended, do not remind the user: put the evidence in askNotes with ended true. " +
        "If you find none, judge what silence costs the user. If it costs something real, give one short reminder. If not, or if it has no deadline and you cannot see the user's answer in the source (for example a LinkedIn message, a call, or a chat in another app), put the id in letGo and do not name the item. Each item needs one of the three. A reminder never takes the subject. When the body has news, a reminder never takes its first sentence.",
      due,
    ) +
    part(
      "Earlier briefings already told the user about these items. Do not name one, in the body or in the subject, unless evidence of this run changes it. " +
        "A search that found nothing is not evidence, and neither is a notice that only repeats the request.",
      quiet,
    )
  );
}

const KNOWN_ACT_OUTCOME_TEXT = {
  done: "It worked.",
  refused: "The sign-in was refused.",
  failed: "It failed.",
  unknown: "Nothing confirmed the result.",
} as const satisfies Record<NonNullable<KnownAct["outcome"]>, string>;

/**
 * The acts that Alfred has its own record of, as seed facts. They answer "who did this?" for an
 * access notice, so the composer does not report the user's own sign-in as a risk. The account
 * label and the tool name are provider text.
 */
function knownActFacts(known: KnownActsRead | undefined, timezone: IanaTimezone): string {
  if (known === undefined || known.acts.length === 0) return "";

  const zone = inZone(timezone);

  const actText = (field: string, text: string) =>
    untrustedText({ source: "integration", field: `act_${field}` }, text);

  const lines = known.acts.map((act) => {
    const account =
      act.accountLabel === null ? "" : ` (account ${actText("account", act.accountLabel)})`;

    const what =
      act.actor === "user"
        ? `The user did this in Alfred: ${act.act}`
        : `Alfred did this: ${actText("tool", act.tool)}`;

    const outcome =
      act.outcome === null ? "No end is recorded." : KNOWN_ACT_OUTCOME_TEXT[act.outcome];

    return `- ${zone.format(act.startedAt)}, ${actText("service", act.serviceName)}${account}. ${what}. ${outcome}`;
  });

  return (
    `\n\nThe known acts: what the user did on a connection in Alfred, and what Alfred wrote to another service, in the user's time zone. ` +
    `A notice from the same service about the same account at the same time reports that act, so it is not a risk and not news. ` +
    `A near time alone is not a match. An act answers only who did it, and an act that is not here is not known.` +
    (known.capped ? ` This list holds only the newest acts.` : "") +
    `\n\n${lines.join("\n")}`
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
  | "calendar"
  | "weather"
  | "officialWarnings"
  | "brokenConnections"
  | "provenance"
  | "standingInstructions"
  | "askStandings"
  | "knownActs"
  | "openAskViolations"
  | "missingConnectionNotices"
> & {
  /** The connected services that the run can read (`connectedReadsText`). Empty when none. */
  readonly connectedReads: string;
};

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
          `Start with three reads in one step: your recent briefings, list_emails_since, and list_loops. ` +
          `Read your recent briefings with alfred.outputs.list({ kind: "briefing" }). ` +
          `When this run has system.code_run, each read with a name that starts with alfred., integrations., or mcp. is a function inside its script, in every step: a direct call to one fails. ` +
          BRIEFING_EVIDENCE_TASK +
          ` End with dump_briefing.` +
          currentTimeFact({
            at: args.untilIngestedAt,
            timezone: args.timezone,
            briefingDate: args.briefingDate,
          }) +
          dayShapeFacts(args.dayShape) +
          ciTargetFacts(args.dayShape, args.timezone) +
          deployFacts(args.dayShape, args.timezone) +
          officialWarningFacts({
            officialWarnings: args.officialWarnings,
            provenance: args.provenance ?? [],
            timezone: args.timezone,
          }) +
          calendarFacts(args.calendar, args.timezone) +
          weatherFacts(args.weather) +
          (args.connectedReads === "" ? "" : `\n\n${args.connectedReads}`) +
          brokenConnectionFacts(args.brokenConnections) +
          instructionFacts.text +
          knownActFacts(args.knownActs, args.timezone) +
          toldAskFacts(args.askStandings) +
          // No list is a gather from before this build. It states nothing, so it adds no fact.
          inputProvenanceFacts(args.provenance ?? []) +
          openAskCorrection(args.openAskViolations ?? []) +
          connectionNoticeCorrection(args.missingConnectionNotices ?? []),
      },
    ],
    standingInstructions: instructionFacts.sent,
  };
}

/**
 * The day shape and the calendar of a run that gathered before those fields existed. The tools
 * that the request facts replaced read the source again in that case, so the request does too.
 * Weather and warnings had no such read: their absence states nothing.
 */
async function withEarlierGatherReads(args: RunBriefingAgentArgs): Promise<RunBriefingAgentArgs> {
  const dayShape =
    args.dayShape ??
    (await gatherDayShape({
      userId: args.userId,
      windowStart: args.activityWindow.start,
      windowEnd: args.activityWindow.end,
    }));

  if (args.calendar !== undefined) return { ...args, dayShape };

  const calendar = await gatherCalendarContribution({
    userId: args.userId,
    briefingDate: args.briefingDate,
    timezone: args.timezone,
    slot: args.slot,
  });

  return {
    ...args,
    dayShape,
    calendar: calendar.value,
    provenance: [
      ...(args.provenance ?? []).filter((entry) => entry.input !== "calendar"),
      ...calendar.provenance,
    ],
  };
}

export async function runBriefingAgent(
  gathered: RunBriefingAgentArgs,
): Promise<RunBriefingAgentResult> {
  const args = await withEarlierGatherReads(gathered);

  const userNote = await readUserNoteGrounding(args.userId, args.timezone);

  const system = buildSystemPrompt({
    slot: args.slot,
    recipientFirstName: args.recipientFirstName,
    selfIdentity: [selfIdentityGrounding(), userNote.text].filter(Boolean).join("\n\n"),
  });

  const bag = buildBriefingTools({
    userId: args.userId,
    sinceIngestedAt: args.sinceIngestedAt,
    untilIngestedAt: args.untilIngestedAt,
    timezone: args.timezone,
    loops: args.loops,
    footprintVerdicts: args.footprintVerdicts,
    askStandings: args.askStandings,
    requestEvidence: [
      ...(args.dayShape?.deploys ?? []).map(deployEvidenceKey),
      ...(args.calendar?.events ?? []).map(calendarEvidenceKey),
    ],
  });

  const { briefingReadTools } = await import("@alfred/assistant/execution");
  // One fact per target and need (ADR-0138), across every pass of this compose.
  const repairs = new Map<string, ChatConnectNudge>();

  const reads = await briefingReadTools(args, {
    document: bag.noteDocumentRead,
    evidence: bag.noteEvidence,
    repair: (repair) => mergeConnectNudges(repairs, [repair]),
  });

  const { seed, standingInstructions } = buildBriefingSeed({
    ...args,
    knownActs: await readKnownActs({ userId: args.userId, window: args.activityWindow }),
    connectedReads: reads.connectedReads,
  });

  const draft = await draftBriefing({
    system,
    seed,
    bag,
    readTools: reads.tools,
    generate: (pass, call) =>
      meteredGenerateText(
        { ...call, abortSignal: AbortSignal.timeout(PASS_TIMEOUT_MS[pass]) },
        {
          // `briefing` is the cost bucket (ADR-0041), not the call shape. Langfuse tags
          // (`call_kind:llm`, `cost_kind:briefing`) split both back out.
          kind: "briefing",
          role: "briefing",
          userId: args.userId,
          runId: args.runId,
          stepId: args.stepId,
          name: `agent:daily-briefing:${args.slot}${pass === "write" ? ":write" : ""}`,
        },
      ),
  });

  return {
    briefing: draft.briefing,
    usage: draft.usage,
    modelId: draft.modelId,
    steps: draft.steps,
    standingInstructions,
    // The messages of every step of both passes.
    transcript: composerRecord(seed, draft.messages),
    // The repairs that this compose's own reads reported (ADR-0138, decision 2).
    repairs: [...repairs.values()],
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
    `Rewrite the briefing. Name a closed object only as finished work, in the past tense, or leave it out. ` +
    `Never ask the user to review, approve, merge, or follow up on it.`
  );
}
