import { gatherCalendarContribution, gatherDayShape } from "../gather";
import {
  emailCursorInWindow,
  listEmailsSinceWatermark,
  listPriorBriefings,
  OUTSIDE_TRIAGE_VALUES,
  readEmailDocument,
  type EmailListPage,
  type EmailReadResult,
  type PriorBriefingSummary,
} from "../read";
import { sanitizeVoice } from "@alfred/ai/voice";
import { tool, type ToolSet } from "@alfred/ai";
import {
  ACTIVITY_VERBS,
  briefingConnectionNoticeSchema,
  INTEGRATIONS,
  type ActivityVerb,
  type BriefingConnectionNotice,
  type BriefingFootprintVerdict,
  type BriefingGather,
  type BriefingLoop,
  type CalendarContribution,
  type DayShape,
  type IanaTimezone,
  type OfficialWarning,
  type WeatherContribution,
} from "@alfred/contracts";
import { ACTIVITY_SOURCE_SLUGS, type ActivityWindow } from "@alfred/assistant/connections";
import { inZone, type LocalDateKey } from "@alfred/assistant/time";
import { z } from "zod";
import {
  activityCursorExists,
  activityCursorSchema,
  countActivityEvents,
  readActivityEvents,
  type ActivityCounts,
} from "../../knowledge";
import { activityActorLabel } from "../activity-lines";

/**
 * Narrow toolset for the briefing agent. There is no send, draft, or web search tool:
 * a tool that does not exist cannot be misused. The loop must end in `dump_briefing`,
 * whose schema validates the body. `list_action_items` and `list_meeting_preps` are
 * stubs that return `[]`.
 */

export interface BriefingToolBag {
  tools: ToolSet;
  /** Null until the agent calls `dump_briefing`. */
  getDumped(): DumpedBriefing | null;
}

export interface DumpedBriefing {
  subject: string;
  bodyText: string;
  /** Prose markdown. `@alfred/mailer` renders it; the model never writes HTML. */
  bodyMarkdown: string;
  /** For audit logging only. */
  citedDocumentIds: string[];
  /** One line for ops logs. */
  rationale: string | null;
  /** The composer's words about each broken connection, keyed by the fact's `key`. */
  connectionNotices: BriefingConnectionNotice[];
}

interface BuildArgs {
  userId: string;
  slot: "morning" | "evening";
  /** Lower bound for `list_emails_since`. */
  sinceIngestedAt: Date | null;
  /** Frozen "now". */
  untilIngestedAt: Date;
  /**
   * The gather's activity window (`readBriefingActivityWindow`), which `list_activity` and
   * `get_day_shape` read. It is the window of the coverage facts in the briefing request.
   */
  activityWindow: ActivityWindow;
  /** Anchors the calendar window. */
  briefingDate: LocalDateKey;
  /** Local day boundaries for the calendar window. */
  timezone: IanaTimezone;
  /** The verdict of each loop, from the gather (`verifyLoops`). */
  loops: BriefingLoop[];
  /**
   * The footprint verdict of each broadcast the gather weighed (ADR-0135 slice 2), keyed by
   * document id. `list_emails_since` merges it into its items. Absent on a run from before the
   * field: no item carries a verdict.
   */
  footprintVerdicts?: Readonly<Record<string, BriefingFootprintVerdict>> | undefined;
  /**
   * The gather's day shape. It holds the live GitHub read, which a recompute here would repeat.
   * Absent on a run that gathered before this field existed; the tool then recomputes.
   */
  dayShape?: DayShape | undefined;
  /**
   * The gather's calendar read, so `list_calendar_events` and the gather's calendar statement come
   * from one read. `null`: the gather could not read the calendar, and its statement says why.
   * Absent on a run that gathered before this field existed; the tool then reads the calendar again.
   */
  calendar?: BriefingGather["calendar"] | undefined;
  /**
   * The gather's official warnings (ADR-0117 decision 4). `null`: the gather read no feed, and its
   * statement says why. Absent on a run that gathered before this field. `officialWarningsRead`
   * gives each of the three states its own tool result.
   */
  officialWarnings?: BriefingGather["official_warnings"];
  /**
   * The gather's weather read. `null`: the gather could not read it, and its statement says why.
   * Absent on a run that gathered before this field; the tool then returns `not_recorded`.
   */
  weather?: BriefingGather["weather"] | undefined;
}

/**
 * The `list_official_warnings` result: one status for each state of the gather's warnings field.
 * Only `read` has items, so no other state can look like a read that found no warning.
 *
 * - `read`: Alfred read at least one feed. An empty list says that those feeds had no warning.
 * - `not_read`: the gather read no feed (`null`). Its provenance statement says why.
 * - `not_recorded`: the run gathered before Alfred read warnings (absent). Alfred does not know.
 */
export type OfficialWarningsRead =
  | { readonly status: "read"; readonly items: readonly OfficialWarning[] }
  | { readonly status: "not_read" | "not_recorded" };

export function officialWarningsRead(
  warnings: BriefingGather["official_warnings"],
): OfficialWarningsRead {
  if (warnings === undefined) return { status: "not_recorded" };

  if (warnings === null) return { status: "not_read" };

  return { status: "read", items: warnings.items };
}

/**
 * The `list_weather` result: one status for each state of the gather's weather field. Only `read`
 * holds a value, so no other state can look like a read that found conditions.
 *
 * - `read`: Alfred read the forecast for the briefing day. `weather` holds it.
 * - `not_read`: the gather could not read it (`null`). Its provenance statement says why.
 * - `not_recorded`: the run gathered before Alfred read weather (absent). Alfred does not know.
 */
type WeatherRead =
  | { readonly status: "read"; readonly weather: WeatherContribution }
  | { readonly status: "not_read" | "not_recorded" };

function weatherRead(weather: BriefingGather["weather"] | undefined): WeatherRead {
  if (weather === undefined) return { status: "not_recorded" };

  if (weather === null) return { status: "not_read" };

  return { status: "read", weather };
}

/** Most mails that one `list_emails_since` call returns, and the count when it names none. */
const EMAIL_PAGE_MAX = 60;

/**
 * The `list_emails_since` result. One status for each state, so an unknown cursor cannot look
 * like the end of the window.
 *
 * - `listed`: one page of the window, newest first. `before` gets the next older page, and is
 *   null when the page holds the oldest mail of the window.
 * - `unknown_cursor`: the `before` of the call names no mail of the window. Alfred read no page.
 */
type EmailList =
  | ({ readonly status: "listed" } & EmailListPage)
  | { readonly status: "unknown_cursor"; readonly message: string };

async function listEmails(
  args: Pick<
    BuildArgs,
    "userId" | "sinceIngestedAt" | "untilIngestedAt" | "timezone" | "footprintVerdicts"
  >,
  page: { limit: number; before?: string | undefined },
): Promise<EmailList> {
  const window = {
    userId: args.userId,
    sinceIngestedAt: args.sinceIngestedAt,
    untilIngestedAt: args.untilIngestedAt,
  };

  if (
    page.before !== undefined &&
    !(await emailCursorInWindow({ ...window, before: page.before }))
  ) {
    return {
      status: "unknown_cursor",
      message:
        "The before value names no mail of this window. Send the before value of the previous result, or omit it to get the newest mail.",
    };
  }

  const listed = await listEmailsSinceWatermark({
    ...window,
    timezone: args.timezone,
    // The gather's verdicts: the composer weighs what the gate weighed (ADR-0135 slice 2).
    ...(args.footprintVerdicts === undefined
      ? {}
      : { footprintVerdicts: new Map(Object.entries(args.footprintVerdicts)) }),
    limit: page.limit,
    ...(page.before === undefined ? {} : { before: page.before }),
  });

  return { status: "listed", ...listed };
}

/** Most activity lines that one `list_activity` call returns. */
const ACTIVITY_PAGE_MAX = 25;

/** The activity lines that one `list_activity` call returns when it names no limit. */
const ACTIVITY_PAGE_DEFAULT = 10;

export const listActivityInputSchema = z.object({
  actor: z
    .enum(["user", "other", "any"])
    .default("any")
    .describe("Whose acts to return: the user's, other people's, or both. Defaults to any."),
  verb: z.enum(ACTIVITY_VERBS).optional().describe("Return only acts with this verb."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(ACTIVITY_PAGE_MAX)
    .default(ACTIVITY_PAGE_DEFAULT)
    .describe(
      `Max acts to return, newest first. Defaults to ${ACTIVITY_PAGE_DEFAULT}, at most ${ACTIVITY_PAGE_MAX}.`,
    ),
  before: activityCursorSchema
    .optional()
    .describe(
      "The before value of the previous result. Send it with the same actor and verb to get the next older acts. Omit it to get the newest acts.",
    ),
});

/**
 * One act in the `list_activity` page. `actor` is `you` for the user, else the provider login.
 * `occurredAtLocal` is the same instant as wall-clock time in the user's zone, so the composer
 * does not convert a UTC time when it says when an act happened.
 */
interface ActivityLine {
  readonly verb: ActivityVerb;
  readonly actor: string;
  readonly title: string | null;
  readonly url: string | null;
  readonly occurredAt: string;
  readonly occurredAtLocal: string;
}

/**
 * The sources that the activity record holds: the sources with an activity reducer. The record
 * holds no act from any other source (`no_record`), so `list_activity` names these and nothing
 * else. A new reducer changes this list, and the prompt needs no change.
 */
const RECORDED_SOURCE_NAMES = ACTIVITY_SOURCE_SLUGS.map(
  (slug) => INTEGRATIONS[slug].displayName,
).join(", ");

/**
 * The `list_activity` result. One status for each state, so an unknown cursor cannot look like
 * the end of the list.
 *
 * - `listed`: `counts` covers the whole window, for all filters, so the composer can see the size
 *   of the record before it pages through it. `matched` is the count of acts that pass the filter.
 *   `items` holds one page of them, newest first, and `before` gets the next page.
 * - `unknown_cursor`: the `before` of the call names no activity row. Alfred read no page.
 */
export type ActivityList =
  | {
      readonly status: "listed";
      readonly counts: ActivityCounts;
      readonly matched: number;
      readonly items: readonly ActivityLine[];
      /** The cursor of the next older page, or null when `items` holds the oldest matched act. */
      readonly before: string | null;
    }
  | { readonly status: "unknown_cursor"; readonly message: string };

/** The acts that pass the filter, from the counts of the whole window. */
function matchedCount(
  counts: ActivityCounts,
  filter: z.infer<typeof listActivityInputSchema>,
): number {
  const buckets = filter.actor === "any" ? [counts.user, counts.other] : [counts[filter.actor]];

  return buckets
    .flatMap((bucket) => Object.entries(bucket))
    .filter(([verb]) => filter.verb === undefined || verb === filter.verb)
    .reduce((sum, [, acts]) => sum + acts, 0);
}

async function listActivity(
  args: Pick<BuildArgs, "userId" | "activityWindow" | "timezone">,
  filter: z.infer<typeof listActivityInputSchema>,
): Promise<ActivityList> {
  const window = args.activityWindow;

  if (
    filter.before !== undefined &&
    !(await activityCursorExists({ userId: args.userId, before: filter.before }))
  ) {
    return {
      status: "unknown_cursor",
      message:
        "The before value names no act. Send the before value of the previous result, or omit it to get the newest acts.",
    };
  }

  const [counts, page] = await Promise.all([
    countActivityEvents({ userId: args.userId, window }),
    readActivityEvents({
      userId: args.userId,
      window,
      page: {
        actor: filter.actor === "any" ? undefined : filter.actor,
        verb: filter.verb,
        before: filter.before,
        limit: filter.limit,
      },
    }),
  ]);

  const zone = inZone(args.timezone);

  const items = page.events.toReversed().map(
    (event): ActivityLine => ({
      verb: event.verb,
      actor: activityActorLabel(event.actor),
      title: event.title ?? event.object,
      url: event.url,
      occurredAt: event.occurredAt.toISOString(),
      occurredAtLocal: zone.format(event.occurredAt),
    }),
  );

  return {
    status: "listed",
    counts,
    matched: matchedCount(counts, filter),
    items,
    before: page.before,
  };
}

const dumpInputSchema = z
  .object({
    subject: z.string().min(1).max(200),
    bodyText: z.string().min(1),
    bodyMarkdown: z.string().min(1),
    citedDocumentIds: z.array(z.string()).default([]),
    rationale: z.string().nullable().default(null),
    /** One per broken connection the prompt listed. The send step adds the name and the link. */
    connectionNotices: z.array(briefingConnectionNoticeSchema).default([]),
  })
  .superRefine((value, ctx) => {
    const internalTerms = [
      "unverifiable",
      "work-object",
      "work object",
      "object key",
      "deterministic",
      "state category",
      "object state",
      "provider read",
      "relevance verdict",
      "loop verdict",
      "event receipt",
      "native state",
      "payment loop",
      "open loop",
      "live loop",
      // ADR-0135: the projection's own tokens never reach the user; the hedge is plain words.
      // The bare word stays legal, because sourced content can say "carbon footprint".
      // "in-footprint" also catches "not-in-footprint".
      "in-footprint",
      "footprint projection",
      "footprint verdict",
    ] as const;

    for (const field of ["subject", "bodyText", "bodyMarkdown"] as const) {
      const haystack = value[field].toLowerCase();
      const term = internalTerms.find((candidate) => haystack.includes(candidate));

      if (term) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message:
            `Briefing copy must not expose internal verification terminology (${term}). ` +
            "Rewrite in plain user-facing language or omit the item.",
        });
      }
    }
  });

/**
 * The name of each tool in the bag. The bag `satisfies` a record over this union, so a tool that
 * the union does not name, or a name with no tool, fails `check-types`. A table that names a tool
 * types its keys with this union, so a renamed tool fails there too.
 */
export type BriefingToolName =
  | "list_emails_since"
  | "read_email"
  | "list_prior_briefings"
  | "list_calendar_events"
  | "list_weather"
  | "list_official_warnings"
  | "get_day_shape"
  | "list_activity"
  | "list_loops"
  | "list_action_items"
  | "list_meeting_preps"
  | "dump_briefing";

export function buildBriefingTools(args: BuildArgs): BriefingToolBag {
  let dumped: DumpedBriefing | null = null;

  const tools = {
    list_emails_since: tool({
      description:
        "List Gmail emails ingested since the last successful briefing of this slot, up to the frozen 'until' instant. Returns subjects, senders, snippets, triage labels, a previouslySurfaced flag (true = this item's loop — the thread OR the underlying task/PR it re-notifies about — already went out in a recent briefing; treat it as a continuation, not a fresh item), and an attentionBand (demanding | normal | muted) — never full bodies. Each item also carries receivedAtLocal (the receipt time as wall-clock in the user's timezone, e.g. 'Fri, Jun 26, 3:10 AM' — phrase overnight items by this, not as if they just arrived; null = no timestamp, don't assert a time) and unread (true = still unread, false = the user already opened it, null = unknown — never assume unseen; soften an already-read item away from a fresh 'you need to do X'). attentionBand adjusts the triage priority for repeat notifications. correspondentHistory gives the sender's prior mail counts and the stored window when available. " +
        `Each item also carries outsideTriage: null for inbox mail in the Primary and Updates tabs, which triage labels; else where a mail that triage did not judge sits: ${OUTSIDE_TRIAGE_VALUES}. ` +
        "A provider's own broadcast may also carry footprint, the verdict of the check against the user's world (connections, owned things, the user's own mail to it, months of stored mail): 'not-in-footprint' = likely does not apply, never lead and collapse to one trailing hedged sentence; 'unknown' = the check could not look, keep weight but soften; 'in-footprint' = the provider is in the user's world, keep today's weight. An item without the field was not weighed, which proves neither that it is not a broadcast nor that it touches the user's world. " +
        "Call read_email if you need the body for a specific message. " +
        "Returns { status: 'listed', items, before }, or { status: 'unknown_cursor', message } when before names no mail of this window: then fix before, because Alfred read no page. items holds one page, the newest mail first. " +
        "When before is not null, the window holds older mail that this page does not show, and a mail that asks something of the user can be among it: call again with that before value until before is null, or until you know that the older mail cannot change the briefing. Never say that you saw all the mail while before is not null.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(EMAIL_PAGE_MAX)
          .default(EMAIL_PAGE_MAX)
          .describe(`Max mails to return. Defaults to ${EMAIL_PAGE_MAX}.`),
        before: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The before value of the previous result. Send it to get the next older mail. Omit it to get the newest mail.",
          ),
      }),
      execute: async (page): Promise<EmailList> => listEmails(args, page),
    }),

    read_email: tool({
      description:
        "Read the body of one email by its document_id (from list_emails_since). Bodies over 8000 chars are truncated; the response flags this. Don't call this for every email — only when the snippet isn't enough to write the briefing.",
      inputSchema: z.object({
        documentId: z.string().describe("Document id from list_emails_since."),
      }),
      execute: async ({ documentId }): Promise<EmailReadResult | { error: string }> => {
        const row = await readEmailDocument({ userId: args.userId, documentId });

        if (!row) return { error: `document not found: ${documentId}` };

        return row;
      },
    }),

    list_prior_briefings: tool({
      description:
        "Read the user's recent prior briefing bodies (both slots interleaved by run time). This is the memory mechanism — an evening briefing should check what morning surfaced so it can close loops naturally; a morning should check yesterday's evening for context.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(10)
          .default(5)
          .describe("How many recent briefings to fetch. Defaults to 5."),
      }),
      execute: async ({ limit }): Promise<PriorBriefingSummary[]> => {
        return listPriorBriefings({ userId: args.userId, limit });
      },
    }),

    list_calendar_events: tool({
      description:
        "List the user's calendar events in the briefing window (today through end of tomorrow; for the evening slot, from the gather onward). Returns title, start/end, attendees, and location per event. The list is the calendar read that this briefing's gather made. An empty array is not proof of a clear day. When the briefing request says that the calendar could not be read, follow that fact. Otherwise an empty calendar is not news: do not mention it.",
      inputSchema: z.object({
        window: z
          .enum(["today", "today_and_tomorrow", "rest_of_today_and_tomorrow"])
          .describe(
            "Hint for which range you want. The actual window is derived from the briefing slot — morning covers today+tomorrow, evening covers the rest of today+tomorrow.",
          ),
      }),
      execute: async (_input): Promise<CalendarContribution["events"]> => {
        // The gather's read: a second read here could disagree with the gather's statement.
        if (args.calendar !== undefined) return args.calendar?.events ?? [];

        // A run that gathered before the field existed stated nothing, so a fresh read is safe.
        const contribution = await gatherCalendarContribution({
          userId: args.userId,
          briefingDate: args.briefingDate,
          timezone: args.timezone,
          slot: args.slot,
        });

        return contribution.value?.events ?? [];
      },
    }),

    list_weather: tool({
      description:
        "The weather for the briefing day, from the forecast read that this briefing's gather made: { status, weather? }. weather holds the current conditions (temperatureC, apparentTemperatureC, description) and the day's forecast (highC, lowC, precipitationMm, description) for the place that the gather read — the user's place, or the default city for their time zone when the briefing request says so. Use it only where it touches something real in the briefing: rain against an outdoor plan, heat against a walk, the day's first cold morning. Say nothing when nothing in the day's story needs it; weather with nothing to attach to is filler. Never invent numbers, and never mention the weather from memory or a prior briefing: only this result. status 'not_read': the gather could not read it, and the briefing request says why; follow that fact. status 'not_recorded': this run has no record of a weather read, so you do not know the weather: do not mention it.",
      inputSchema: z.object({}),
      execute: async (): Promise<WeatherRead> => weatherRead(args.weather),
    }),

    list_official_warnings: tool({
      description:
        "The full details of the official hazard warnings that the briefing request lists: a cyclone, flood, earthquake, volcano, or wildfire alert from GDACS, or a district warning from India's NDMA Sachet (IMD, CWC, or a state authority). The briefing request already gives each warning's issuer, event, severity, area, and time, so call this tool only for a headline or a link. Returns { status, items }. status 'read': Alfred read at least one feed, and items holds each warning whose area contains the place that the briefing request names, most severe first. A geometry or district match selected each one, not a model. An empty items list means that the feeds Alfred read had no warning for the place, not that no hazard exists: do not mention it. status 'not_read': Alfred read no feed, and the briefing request says why. status 'not_recorded': this run has no record of a warnings read, so you do not know whether a warning exists: do not mention warnings. Neither status has items, and neither means that no warning exists.",
      inputSchema: z.object({}),
      execute: async (): Promise<OfficialWarningsRead> =>
        officialWarningsRead(args.officialWarnings),
    }),

    get_day_shape: tool({
      description:
        "Deterministic read of how active the day actually was: { activityVolume: 'busy'|'normal'|'quiet', shipped: [{title, url}], shippedTotal?: number, ciTargets?: [{target, headSha, passed, failed, lastFinishedAt}] }, computed from connected-tool activity (GitHub) over the briefing window. `shipped` holds the newest merges; `shippedTotal`, when present, is the full merge count for the window and can be larger than `shipped`. `ciTargets` is the current CI state of each branch whose checks changed in the window: the finished check suites of its newest commit, and when the newest one finished (UTC). The briefing request already states it in your time zone. Use it to ground the day's tone — NEVER call the day 'quiet' or 'slow' when activityVolume is 'busy' or 'normal'. `shipped` is the source of what merged: summarize it in your own words when the day's story carries it ('a batch of the X work shipped'), and name PR numbers only when one merge is itself the story.",
      inputSchema: z.object({}),
      execute: async (): Promise<DayShape> => {
        if (args.dayShape) {
          // The email-demand fields steer the gate, not the prose.
          const { demandingEmailCount: _demand, topEmailBand: _band, ...dayShape } = args.dayShape;

          return dayShape;
        }

        return gatherDayShape({
          userId: args.userId,
          windowStart: args.activityWindow.start,
          windowEnd: args.activityWindow.end,
        });
      },
    }),

    list_activity: tool({
      description: `The activity record over the briefing window: what the user did and what other people did. The record holds acts from ${RECORDED_SOURCE_NAMES} only. It holds no acts from the user's other tools, so a small or empty result says nothing about them: never call the day quiet in those tools, and do not list the tools that it does not cover. The verbs are: ${ACTIVITY_VERBS.join(", ")}. Returns { status: 'listed', counts, matched, items, before }, or { status: 'unknown_cursor', message } when before names no act: then fix before, because Alfred read no page. counts gives the number of acts by actor (user, other) and verb for the whole window, for all filters. counts.unreadable is the number of rows of the window that Alfred cannot read; when it is above zero, the record is not complete. matched is the number of acts that pass the filter. items holds the newest acts that pass the filter, at most limit, each with verb, actor ('you' or a login), title, url, occurredAt (UTC), and occurredAtLocal (the same time as wall-clock in the user's timezone, e.g. 'Mon, Nov 2, 9:32 PM'). When you say when an act happened, use occurredAtLocal only. Call an act overnight only when occurredAtLocal is after midnight. To get older acts, send before from the result with the same filter. before is null when no older act passes the filter. An act can have an occurredAt before the window when its event reached Alfred late; it is still new to the user. Use counts to see the shape of the window, then page with actor and verb to find what matters. You decide which acts are worth a sentence; most are not. Never list pull requests or pushes: recap work in one collapsed clause. An act is evidence of what occurred, not the current state of the thing. So an act never closes a loop, also a merged or closed act: only a closed item of list_loops, or get_day_shape.shipped for the same object, closes a loop. This tool never grants closure authority. An empty result is not proof of a quiet window: when the briefing request says that the activity record is incomplete, follow that fact.`,
      inputSchema: listActivityInputSchema,
      execute: async (filter): Promise<ActivityList> => listActivity(args, filter),
    }),

    list_loops: tool({
      description:
        "List the loops of the user: each thing (a pull request, a deploy target, a CI branch) that a recent priority email or an open todo points to, with one verdict. open: the thing is still active or failed, so the ask can still matter. closed: a provider fact proved that the thing resolved or was abandoned; stateAt is the time of that fact. A closed thing that no email points to is listed only when it closed in the last few days. unverified: Alfred could not check the thing in this run; the item holds the last known state, and it never means closed. evidence is stored_state when the stored state was clear, or live_read when Alfred read the provider in this run. documentIds names the emails that point to the thing, so you can match a loop to its email. Only a closed item may close a loop. An email that no item names, or that an open or unverified item names, stays live. The verdict names, the evidence values, and the field names are internal: never copy them into user-facing prose.",
      inputSchema: z.object({}),
      execute: async (): Promise<BriefingLoop[]> => args.loops,
    }),

    list_action_items: tool({
      description:
        "List the user's open action items extracted by the action-items agent. NOT YET WIRED — returns []. The action-items agent (webhook-driven) ships separately.",
      inputSchema: z.object({
        status: z.enum(["open", "any"]).default("open"),
      }),
      execute: async (_input): Promise<unknown[]> => {
        return [];
      },
    }),

    list_meeting_preps: tool({
      description:
        "List meeting prep notes produced by the meeting-prep agent for upcoming external meetings. NOT YET WIRED — returns []. The meeting-prep agent ships separately.",
      inputSchema: z.object({
        window: z.enum(["today", "tomorrow", "today_and_tomorrow"]).default("today_and_tomorrow"),
      }),
      execute: async (_input): Promise<unknown[]> => {
        return [];
      },
    }),

    dump_briefing: tool({
      description:
        "Terminal write. Submit the final composed briefing. Call this exactly once when you're done — calling it ends the loop. subject, bodyText, and bodyMarkdown are all required; cite documentIds for items you referenced inline. The body should be conversational prose (no bullets), read naturally on its own, and contain no internal verification terminology such as 'unverifiable', 'work-object', 'object key', or 'provider read'. When the prompt lists connections that need repair, write one connectionNotices entry per listed key; leave it empty otherwise.",
      inputSchema: dumpInputSchema,
      execute: async (input): Promise<{ ok: true }> => {
        // The model keeps em dashes despite the prompt. This is the one place before persist and send.
        dumped = dumpInputSchema.parse({
          subject: sanitizeVoice(input.subject),
          bodyText: sanitizeVoice(input.bodyText),
          bodyMarkdown: sanitizeVoice(input.bodyMarkdown),
          citedDocumentIds: input.citedDocumentIds,
          rationale: input.rationale,
          connectionNotices: input.connectionNotices.map((notice) => ({
            key: notice.key,
            text: sanitizeVoice(notice.text),
          })),
        });

        return { ok: true };
      },
    }),
  } as const satisfies Record<BriefingToolName, ToolSet[string]>;

  // `slot` is used by the system prompt, not the tools.
  void args.slot;

  return {
    tools,
    getDumped: () => dumped,
  };
}
