import {
  emailCursorInWindow,
  listEmailsSinceWatermark,
  listPriorBriefings,
  OUTSIDE_TRIAGE_VALUES,
  type EmailListPage,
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
  type BriefingLoop,
  DAILY_BRIEFING_WORKFLOW_SLUG,
  type IanaTimezone,
  type ToolName,
} from "@alfred/contracts";
import { ACTIVITY_SOURCE_SLUGS, type ActivityWindow } from "@alfred/assistant/connections";
import { inZone } from "@alfred/assistant/time";
import {
  executeToolCallRound,
  resolveToolSurface,
  type ToolCallRun,
} from "@alfred/assistant/tool-runtime";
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
 * The briefing agent's own tools. The loop must end in `dump_briefing`, whose schema validates the
 * body. The gather's calendar, weather, official warnings, and day shape are facts of the briefing
 * request, not tools (run-surface.md decision 19 and §3). The tools that remain move onto the run
 * surface in a later slice of harness.md §11 step 3.
 */

export interface BriefingToolBag {
  tools: ToolSet;
  /** Null until the agent calls `dump_briefing`. */
  getDumped(): DumpedBriefing | null;
  /** A document id that the composer actually received from a source. */
  noteDocumentRead(documentId: string): void;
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
  /** Lower bound for `list_emails_since`. */
  sinceIngestedAt: Date | null;
  /** Frozen "now". */
  untilIngestedAt: Date;
  /**
   * The gather's activity window (`readBriefingActivityWindow`), which `list_activity` reads. It
   * is the window of the coverage facts in the briefing request.
   */
  activityWindow: ActivityWindow;
  /** The user's zone, for the local times of the mail and the acts. */
  timezone: IanaTimezone;
  /** The verdict of each loop, from the gather (`verifyLoops`). */
  loops: BriefingLoop[];
  /**
   * The footprint verdict of each broadcast the gather weighed (ADR-0135 slice 2), keyed by
   * document id. `list_emails_since` merges it into its items. Absent on a run from before the
   * field: no item carries a verdict.
   */
  footprintVerdicts?: Readonly<Record<string, BriefingFootprintVerdict>> | undefined;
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
 * The name of each briefing-local tool. The local set `satisfies` a record over this union, so a tool that
 * the union does not name, or a name with no tool, fails `check-types`. A table that names a tool
 * types its keys with this union, so a renamed tool fails there too.
 */
export type BriefingToolName =
  | "list_emails_since"
  | "list_prior_briefings"
  | "list_activity"
  | "list_loops"
  | "dump_briefing";

const RECORD_READS = [
  "alfred.record.find",
  "alfred.record.get",
] as const satisfies readonly ToolName[];

const RECORD_CAPABILITIES = RECORD_READS.map((name) => ({ tool: name }));

type BriefingDispatchStep = Pick<ToolCallRun, "runId" | "stepId" | "attempt" | "fence">;

function buildBriefingRecordTools(
  args: BuildArgs,
  step: BriefingDispatchStep,
  noteDocumentRead: BriefingToolBag["noteDocumentRead"],
): ToolSet {
  const run: ToolCallRun = {
    ...step,
    workflow: DAILY_BRIEFING_WORKFLOW_SLUG,
    userId: args.userId,
    timezone: args.timezone,
    caller: "boss",
    runContext: { caller: "boss", interaction: "background" },
    allowedTools: RECORD_READS,
    requiredCapabilities: RECORD_CAPABILITIES,
  };

  const surface = resolveToolSurface({ activeNames: RECORD_READS, context: run.runContext });
  const tools: ToolSet = {};

  for (const toolName of RECORD_READS) {
    const definition = surface.tools[toolName];

    if (definition === undefined) throw new Error(`[briefing] Missing shared read: ${toolName}`);

    const executable = { ...definition };

    executable.execute = async (input: unknown, { toolCallId }: { toolCallId: string }) => {
      const round = await executeToolCallRound({
        run,
        transcript: [],
        activeNames: RECORD_READS,
        calls: [{ toolName, toolCallId, input }],
      });

      if (round.kind === "waiting") {
        throw new Error(`[briefing] Shared record read unexpectedly waited: ${toolName}`);
      }

      for (const ref of round.calls[0]?.effects.evidence?.refs ?? []) {
        if (ref.kind === "record" && ref.store === "documents") noteDocumentRead(ref.id);
      }

      const message = round.transcript[0];
      const part = message?.role === "tool" ? message.content[0] : undefined;
      const output = part?.type === "tool-result" ? part.output : undefined;

      if (output?.type === "json" || output?.type === "error-json") return output.value;

      throw new Error(`[briefing] Shared record read has no result: ${toolName}`);
    };

    tools[toolName] = executable;
  }

  return tools;
}

export function buildBriefingTools(args: BuildArgs, step?: BriefingDispatchStep): BriefingToolBag {
  let dumped: DumpedBriefing | null = null;
  const readDocumentIds = new Set<string>();

  function noteDocumentRead(id: string): void {
    readDocumentIds.add(id);
  }

  const tools = {
    list_emails_since: tool({
      description:
        "List Gmail emails ingested since the last successful briefing of this slot, up to the frozen 'until' instant. Returns subjects, senders, snippets, triage labels, a previouslySurfaced flag (true = this item's loop — the thread OR the underlying task/PR it re-notifies about — already went out in a recent briefing; treat it as a continuation, not a fresh item), and an attentionBand (demanding | normal | muted) — never full bodies. Each item also carries receivedAtLocal (the receipt time as wall-clock in the user's timezone, e.g. 'Fri, Jun 26, 3:10 AM' — phrase overnight items by this, not as if they just arrived; null = no timestamp, don't assert a time) and unread (true = still unread, false = the user already opened it, null = unknown — never assume unseen; soften an already-read item away from a fresh 'you need to do X'). attentionBand adjusts the triage priority for repeat notifications. correspondentHistory gives the sender's prior mail counts and the stored window when available. " +
        `Each item also carries outsideTriage: null for inbox mail in the Primary and Updates tabs, which triage labels; else where a mail that triage did not judge sits: ${OUTSIDE_TRIAGE_VALUES}. ` +
        "A provider's own broadcast may also carry footprint, the verdict of the check against the user's world (connections, owned things, the user's own mail to it, months of stored mail): 'not-in-footprint' = likely does not apply, never lead and collapse to one trailing hedged sentence; 'unknown' = the check could not look, keep weight but soften; 'in-footprint' = the provider is in the user's world, keep today's weight. An item without the field was not weighed, which proves neither that it is not a broadcast nor that it touches the user's world. " +
        "Open a document with alfred.record.get when the snippet does not establish what happened or who must act. " +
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
      execute: async (page): Promise<EmailList> => {
        const result = await listEmails(args, page);

        if (result.status === "listed") {
          for (const item of result.items) noteDocumentRead(item.documentId);
        }

        return result;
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

    list_activity: tool({
      description: `The activity record over the briefing window: what the user did and what other people did. The record holds acts from ${RECORDED_SOURCE_NAMES} only. It holds no acts from the user's other tools, so a small or empty result says nothing about them: never call the day quiet in those tools, and do not list the tools that it does not cover. The verbs are: ${ACTIVITY_VERBS.join(", ")}. Returns { status: 'listed', counts, matched, items, before }, or { status: 'unknown_cursor', message } when before names no act: then fix before, because Alfred read no page. counts gives the number of acts by actor (user, other) and verb for the whole window, for all filters. counts.unreadable is the number of rows of the window that Alfred cannot read; when it is above zero, the record is not complete. matched is the number of acts that pass the filter. items holds the newest acts that pass the filter, at most limit, each with verb, actor ('you' or a login), title, url, occurredAt (UTC), and occurredAtLocal (the same time as wall-clock in the user's timezone, e.g. 'Mon, Nov 2, 9:32 PM'). When you say when an act happened, use occurredAtLocal only. Call an act overnight only when occurredAtLocal is after midnight. To get older acts, send before from the result with the same filter. before is null when no older act passes the filter. An act can have an occurredAt before the window when its event reached Alfred late; it is still new to the user. Use counts to see the shape of the window, then page with actor and verb to find what matters. You decide which acts are worth a sentence; most are not. Never list pull requests or pushes: recap work in one collapsed clause. An act is evidence of what occurred, not the current state of the thing. So an act never closes a loop, also a merged or closed act: only a closed item of list_loops, or the same object in the shipped work of the day shape in the briefing request, closes a loop. This tool never grants closure authority. An empty result is not proof of a quiet window: when the briefing request says that the activity record is incomplete, follow that fact.`,
      inputSchema: listActivityInputSchema,
      execute: async (filter): Promise<ActivityList> => listActivity(args, filter),
    }),

    list_loops: tool({
      description:
        "List the loops of the user: each thing (a pull request, a deploy target, a CI branch) that a recent priority email or an open todo points to, with one verdict. open: the thing is still active or failed, so the ask can still matter. closed: a provider fact proved that the thing resolved or was abandoned; stateAt is the time of that fact. A closed thing that no email points to is listed only when it closed in the last few days. unverified: Alfred could not check the thing in this run; the item holds the last known state, and it never means closed. evidence is stored_state when the stored state was clear, or live_read when Alfred read the provider in this run. documentIds names the emails that point to the thing, so you can match a loop to its email. Only a closed item may close a loop. An email that no item names, or that an open or unverified item names, stays live. The verdict names, the evidence values, and the field names are internal: never copy them into user-facing prose.",
      inputSchema: z.object({}),
      execute: async (): Promise<BriefingLoop[]> => args.loops,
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

  return {
    tools:
      step === undefined
        ? tools
        : { ...tools, ...buildBriefingRecordTools(args, step, noteDocumentRead) },
    getDumped: () =>
      dumped === null
        ? null
        : {
            ...dumped,
            citedDocumentIds: dumped.citedDocumentIds.filter((id) => readDocumentIds.has(id)),
          },
    noteDocumentRead,
  };
}
