import { parseStoredTranscript, toStoredTranscript, type TranscriptMessage } from "@alfred/ai";
import { logger } from "@alfred/logging";
import { gatherBriefing } from "./gather";
import { inZone, parseLocalDateKey } from "@alfred/assistant/time";
import { settings } from "@alfred/assistant/settings";
import { readInstructionsInWords, type InstructionsInWordsRead } from "@alfred/assistant/knowledge";
import { resolveBriefingPreferences } from "./preferences";
import {
  fetchLatestWatermark,
  gatherCounts,
  gatheredBrokenConnections,
  listGatheredBrokenConnections,
  isQuietMorning,
  readBriefingActivityWindow,
  sendableOfficialWarningCount,
} from "./read";
import {
  beginBriefing,
  briefingSendAttemptSchema,
  markBriefingComposed,
  markBriefingComposing,
  markBriefingFailed,
  markBriefingGathering,
  markBriefingSent,
  markBriefingSuppressed,
  type BriefingSendAttempt,
} from "./store";
import { deliveredWith } from "./ask-mentions";
import { claimDraftAsks, draftAsksHold, readAskStandings, startAskLedger } from "./ask-store";
import { send } from "@alfred/assistant/delivery";
import { emailLogoUrl } from "@alfred/assistant/settings";
import type { StepContext, StepResult } from "@alfred/assistant/execution";
import {
  brokenConnectionRepairPath,
  checkRepairs,
  describeBrokenConnection,
  listBrokenConnections,
  readBriefingBrokenConnections,
  type BriefingBrokenConnections,
  type BrokenConnection,
} from "@alfred/assistant/connections";
import {
  assertNever,
  briefingClosedLoopSchema,
  briefingConnectionNoticeSchema,
  briefingGatherSchema,
  briefingLoopSchema,
  chatConnectNudgesSchema,
  dayShapeSchema,
  deliveryAlertSchema,
  ianaTimezoneSchema,
  mergeConnectNudges,
  mcpConnectionAlertSchema,
  type BriefingClosedLoop,
  type BriefingConnectionNotice,
  type BriefingGather,
  type BriefingLoop,
  type ChatConnectNudge,
  sanitizeToolResult,
  toMessage,
  briefingAskRecordSchema,
  type BriefingAskRecord,
} from "@alfred/contracts";
import type { RepairCheckItem } from "@alfred/contracts/app-errors";
import { db } from "@alfred/db";
import { user } from "@alfred/db/schemas";
import { serverEnv } from "@alfred/env/server";
import { renderBriefingEmail, type BriefingBlockRow } from "@alfred/mailer";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { runBriefingAgent, type StandingInstructionsSent } from "./agent/agent";
import {
  demotesBroadcast,
  storedFootprintWeighSchema,
  type BriefingFootprintWeigh,
} from "./footprint";
import { activityGapCountWithoutRow, blockingProvenance } from "./provenance";
import {
  auditComposedBriefing,
  describeOpenAskViolation,
  downgradeOpenAsks,
  filterDroppedCitations,
  type ComposedBriefingBody,
  type OpenAskViolation,
} from "./open-ask-guard";

/**
 * Daily briefing workflow (ADR-0048): two slots, a watermark delta, and prior-briefing memory.
 * Writes `briefings` through the `store.ts` state machine.
 * Steps:
 *   1. gather: begin or resume the row, freeze the window (last watermark to now), run the
 *      deterministic gather for the suppression signal.
 *   2. compose: a quiet cron morning suppresses with no LLM call. Otherwise run the agent.
 *   3. send: render the email, `notify()` with a slot-scoped idempotency key, mark sent.
 * The agent emits one markdown body: `breaking_summary` is `bodyMarkdown`, and
 * `full_briefing` holds the subject, citation ids, connection notices and repairs.
 * Morning may suppress; evening and manual runs always send.
 */

/** Persisted state contract. Send parses it so older queued runs receive the field defaults. */
export const dailyBriefingStateSchema = z.object({
  slot: z.enum(["morning", "evening"]),
  reason: z.enum(["cron", "manual", "forced"]),
  dryRun: z.boolean().default(false),
  briefingDate: z.string().optional(),
  timezone: ianaTimezoneSchema.optional(),
  recipientName: z.string().nullable().optional(),
  sinceIngestedAt: z.string().nullable().optional(),
  untilIngestedAt: z.string().optional(),
  /**
   * The start of the gather's activity window, which ends at `untilIngestedAt`. Compose gives the
   * same window to the composer tools. Absent on a run persisted before this field; compose then
   * reads the window again. Gather writes it with `toISOString`, so the parse rejects a value
   * that is not a UTC ISO time, and SQL never gets an invalid date. When the window cap moved the
   * start, the `window_clipped` entry in `provenance` states it, so compose needs no other field.
   */
  activitySince: z.iso.datetime().optional(),
  briefingId: z.string().optional(),
  quietDay: z.boolean().optional(),
  closedLoops: z.array(briefingClosedLoopSchema).default([]),
  /**
   * The verdict of each loop (ADR-0120 decision 8). A run persisted before this field stored
   * `loopRelevance` and has no `loops`. It then reads as no loops: no mail drops and no loop
   * reads as closed, because absence never closes a loop.
   */
  loops: z.array(briefingLoopSchema).default([]),
  /**
   * The footprint verdict and its bounded, redacted evidence for each broadcast the gather
   * weighed (ADR-0135 slice 2), keyed by document id. Compose gives the verdicts to
   * `list_emails_since`, so the composer weighs the same verdicts the gate saw. A run persisted
   * before the evidence stored the bare verdict, which still parses. Absent on a run persisted
   * before this field: no mail is weighed, which keeps today's weight.
   */
  footprintVerdicts: z.record(z.string(), storedFootprintWeighSchema).optional(),
  /** The gathered day shape. The briefing request states it, so compose repeats no GitHub read. */
  dayShape: dayShapeSchema.optional(),
  /**
   * The gathered calendar read. The briefing request states it, so the events and the calendar
   * statement in `provenance` come from one read. `null`: the gather could not read the calendar.
   * Absent on a run persisted before this field; compose then reads the calendar again.
   */
  calendar: briefingGatherSchema.shape.calendar.optional(),
  /**
   * The gathered official warnings (ADR-0117 decision 4). Compose puts each warning, with its
   * headline and link, in the composer's seed. `null`: the gather read no feed. Absent on a run
   * persisted before this field; the seed then states no warning.
   */
  officialWarnings: briefingGatherSchema.shape.official_warnings,
  /**
   * The gathered weather read. The briefing request states it, so the value and the weather
   * statement in `provenance` come from one read. `null`: the gather could not read it. Absent on
   * a run persisted before this field; the request then states nothing about it.
   */
  weather: briefingGatherSchema.shape.weather.optional(),
  /**
   * Connections whose delivery broke (ADR-0100 amendment 2026-10-28). Send renders one row for
   * each below the prose. Absent on a run persisted before this field; send then renders none.
   */
  brokenConnections: z.array(deliveryAlertSchema).optional(),
  /** MCP connections the user must repair (item 4 of the same amendment). Absent reads as none. */
  brokenMcpConnections: z.array(mcpConnectionAlertSchema).optional(),
  /**
   * The gathered provenance of each input (ADR-0117 decision 1). Compose gives the composer a fact
   * for each entry that `provenanceAudience` gives to the composer, for an input that the composer
   * reads (`COMPOSER_READS` in `agent/agent.ts`). Send groups blocking entries and alerts by credential
   * when known, and by integration for source-wide failures. Absent on an older
   * run, which states nothing. A run persisted before ADR-0120 slice 2 names the input
   * `loop_relevance`, which the enum no longer holds. An unreadable list reads as absent, so that
   * run resumes and states nothing.
   */
  provenance: briefingGatherSchema.shape.provenance.catch(undefined),
  /**
   * The repairs that this compose's own reads reported (ADR-0138), one per target and need.
   * Send builds the account's row from it, so a repair found during composition gets its button
   * in the email (harness.md decision 30: the repair stays on the briefing's input row). Absent
   * on an older run, which reads as none.
   */
  composeRepairs: chatConnectNudgesSchema.default([]),
  composed: z
    .object({
      subject: z.string(),
      bodyText: z.string(),
      bodyMarkdown: z.string(),
      citedDocumentIds: z.array(z.string()),
      modelId: z.string(),
      /** The composer's notice for each broken connection. A run from before this field has none. */
      connectionNotices: z.array(briefingConnectionNoticeSchema).default([]),
      /** The asks that the prose names (ADR-0139). A run from before this field names none. */
      asks: briefingAskRecordSchema.default({ mentions: [], notes: [], letGo: [] }),
    })
    .optional(),
});

/** The part of the stored email payload that says what one send carried. */
const acceptedPayloadSchema = z.object({ attempt: briefingSendAttemptSchema });

/** A briefing composed before the ask record. */
const NO_ASKS: BriefingAskRecord = { mentions: [], notes: [], letGo: [] };

export type DailyBriefingOperationState = z.infer<typeof dailyBriefingStateSchema>;

export async function runDailyBriefingGather<State extends DailyBriefingOperationState>(
  ctx: StepContext<State>,
): Promise<StepResult<State>> {
  // One bind for the step: the briefing preferences and the gather's weather location share its load.
  const userSettings = settings({ userId: ctx.userId });
  const prefs = await resolveBriefingPreferences(userSettings);
  const timezone = prefs.timezone;

  // Persisted JSON, so the date comes back as a string.
  const briefingDate = ctx.state.briefingDate
    ? parseLocalDateKey(ctx.state.briefingDate)
    : inZone(timezone).day();

  const begun = await beginBriefing({
    userId: ctx.userId,
    briefingDate,
    slot: ctx.state.slot,
    timezone,
    agentRunId: ctx.runId,
  });

  // The unique index blocks a double send; return the terminal row's outcome.
  if (begun.action === "skip_terminal") {
    await ctx.log(
      `gather: skip existing terminal briefing id=${begun.row.id} status=${begun.row.status}`,
    );

    return {
      kind: "done",
      state: { ...ctx.state, briefingId: begun.row.id, briefingDate, timezone },
      output: {
        briefingId: begun.row.id,
        briefingDate,
        slot: ctx.state.slot,
        status: begun.row.status,
        emailSendId: begun.row.emailSendId,
      },
    };
  }

  // A prior run composed but crashed before send. Reuse that prose: a fresh
  // compose wastes a boss-tier call and shifts the watermark window (#158).
  // Only `composed` has prose to reuse.
  if (begun.action === "resume" && begun.row.status === "composed") {
    const { breakingSummary, fullBriefing, watermarkAt } = begun.row;

    // The gather did not run, so read the block rows now. Changed facts can contradict the saved
    // diagnosis even when the connection ids stay the same, so either change needs fresh prose.
    const broken = await readBriefingBrokenConnections(ctx.userId);
    const composedAgainst = gatheredBrokenConnections(begun.row.gather);
    const sameFacts = sameBrokenFacts(broken, composedAgainst);

    if (!sameFacts) {
      await ctx.log(
        `gather: resume composed briefing id=${begun.row.id} — broken connection facts changed ` +
          `(composed=${brokenList(composedAgainst)} now=${brokenList(broken)}); recomposing`,
      );
    }

    // Another slot can send after this prose was composed. It can use the same reminder or tell the
    // same news, and then this prose repeats it.
    const asksHold = await draftAsksHold({
      userId: ctx.userId,
      briefingId: begun.row.id,
      today: briefingDate,
      timezone,
      record: fullBriefing?.asks ?? NO_ASKS,
      exec: db(),
    });

    if (!asksHold) {
      await ctx.log(
        `gather: resume composed briefing id=${begun.row.id} — the ask record changed; recomposing`,
      );
    }

    // Send needs the frozen window end too, so the watermark stops where the prose stops (#158).
    // A row without it (legacy) falls through to a fresh compose.
    if (breakingSummary && fullBriefing && watermarkAt && sameFacts && asksHold) {
      await ctx.log(
        `gather: resume composed briefing id=${begun.row.id} — skipping to send ` +
          `(reuse prose, watermark=${watermarkAt.toISOString()})`,
      );

      return {
        kind: "next",
        state: {
          ...ctx.state,
          briefingId: begun.row.id,
          briefingDate,
          timezone,
          brokenConnections: broken.integrations,
          brokenMcpConnections: broken.mcp,
          // The gather did not run again, so the stored statements still match the prose.
          provenance: begun.row.gather?.provenance ?? [],
          // A new run starts without the prior run's checkpoint. Restore its repairs with the prose.
          composeRepairs: fullBriefing.composeRepairs ?? [],
          // Use the frozen window end, not now.
          untilIngestedAt: watermarkAt.toISOString(),
          composed: {
            subject: fullBriefing.headline,
            // Only the markdown was saved, so reuse it for the plain text too.
            bodyText: breakingSummary,
            bodyMarkdown: breakingSummary,
            citedDocumentIds: fullBriefing.surfacedDocumentIds ?? [],
            modelId: begun.row.model ?? "unknown",
            // The set matched above, so these notices name the connections send renders.
            connectionNotices: fullBriefing.connectionNotices ?? [],
            asks: fullBriefing.asks ?? NO_ASKS,
          },
        },
        nextStep: "send",
      };
    }
  }

  const userRows = await db().select({ name: user.name }).from(user).where(eq(user.id, ctx.userId));
  const recipientName = pickFirstName(userRows[0]?.name ?? null);

  const since = await fetchLatestWatermark({ userId: ctx.userId, slot: ctx.state.slot });
  const until = new Date();
  const activityWindow = await readBriefingActivityWindow({ userId: ctx.userId, end: until });

  let gather: BriefingGather;
  let closedLoops: BriefingClosedLoop[] = [];
  let loops: BriefingLoop[] = [];
  let footprintVerdicts: Record<string, BriefingFootprintWeigh> = {};

  try {
    // Cheap deterministic gather over the same window. Feeds suppression and the surface;
    // the agent still writes the prose.
    const gathered = await gatherBriefing({
      userId: ctx.userId,
      settings: userSettings,
      briefingDate,
      slot: ctx.state.slot,
      timezone,
      windowStart: since ?? undefined,
      windowEnd: until,
      activityWindow,
    });

    gather = gathered.gather;
    closedLoops = gathered.closedLoops;
    loops = gathered.loops;
    footprintVerdicts = gathered.footprintVerdicts;
    await markBriefingGathering({ briefingId: begun.row.id, gather, closedLoops });
  } catch (err) {
    await markBriefingFailed(begun.row.id);
    throw err;
  }

  const counts = gatherCounts(gather);
  // Quiet means no `demanding` email, no activity, no meetings, no read-proven merges, no
  // official warning for the user's place, no email that the classifier failed to judge, and no
  // activity source that the gather could not see
  // (ADR-0064; ADR-0062 amendment 2026-10-27; ADR-0117; ADR-0118). `shippedTotal` is the read's
  // full merge count, and is absent when the read failed, so the gate then behaves as before. With
  // no demand signal, fall back to the raw email count. A warning for the time-zone default city
  // does not count, because a `fallback` does not send a morning.
  const demandingEmailCount = gather.day_shape?.demandingEmailCount;
  const sendableOfficialWarnings = sendableOfficialWarningCount(gather);
  const brokenConnectionCount = listGatheredBrokenConnections(gather).length;
  const activityGapCount = activityGapCountWithoutRow(gather.provenance ?? []);

  // A confidently demoted broadcast is wallpaper (ADR-0135 slice 2): the demand count above
  // already left it out, so this line records how many the fold demoted, with their send
  // decision riding the same number.
  const demotedBroadcastCount = Object.values(footprintVerdicts).filter((weigh) =>
    demotesBroadcast(weigh.verdict),
  ).length;

  const unjudgedEmailCount = gather.day_shape?.unjudgedEmailCount ?? 0;

  const quietDay = isQuietMorning({
    demandingEmailCount,
    emailCount: counts.email,
    activityCount: counts.activity,
    githubMergedTotal: gather.day_shape?.shippedTotal,
    meetingCount: counts.meetings,
    brokenConnectionCount,
    activityGapCount,
    officialWarningCount: sendableOfficialWarnings,
    unjudgedEmailCount,
  });

  await ctx.log(
    `gather: id=${begun.row.id} action=${begun.action} tz=${timezone} date=${briefingDate} ` +
      `since=${since ? since.toISOString() : "(first run)"} until=${until.toISOString()} ` +
      `activity_since=${activityWindow.start.toISOString()} ` +
      `email=${counts.email} demanding=${demandingEmailCount ?? "n/a"} topBand=${gather.day_shape?.topEmailBand ?? "n/a"} ` +
      `activity=${counts.activity} meetings=${counts.meetings} official_warnings=${counts.officialWarnings} sendable_official_warnings=${sendableOfficialWarnings} broken=${brokenConnectionCount} activity_gaps=${activityGapCount} unjudged=${unjudgedEmailCount} ` +
      `broadcasts_demoted=${demotedBroadcastCount} quiet=${quietDay}`,
  );

  return {
    kind: "next",
    state: {
      ...ctx.state,
      briefingId: begun.row.id,
      briefingDate,
      timezone,
      recipientName,
      sinceIngestedAt: since ? since.toISOString() : null,
      untilIngestedAt: until.toISOString(),
      activitySince: activityWindow.start.toISOString(),
      quietDay,
      closedLoops,
      loops,
      footprintVerdicts,
      dayShape: gather.day_shape,
      calendar: gather.calendar,
      officialWarnings: gather.official_warnings,
      weather: gather.weather,
      brokenConnections: gather.broken_connections ?? [],
      brokenMcpConnections: gather.broken_mcp_connections ?? [],
      provenance: gather.provenance ?? [],
    },
    nextStep: "compose",
  };
}

export async function runDailyBriefingCompose<State extends DailyBriefingOperationState>(
  ctx: StepContext<State>,
): Promise<StepResult<State>> {
  const { briefingId, untilIngestedAt, timezone } = ctx.state;

  if (!briefingId || !untilIngestedAt || !ctx.state.briefingDate || !timezone) {
    throw new Error("[daily-briefing] compose entered without gather output");
  }

  // Persisted state stores the day key as a plain string; parse it here.
  const briefingDate = parseLocalDateKey(ctx.state.briefingDate);

  // A quiet cron morning suppresses before the agent runs, so it costs no LLM call. A failed
  // official warnings read is not a quiet signal (harness.md decision 29): its count of zero
  // says nothing, and the composer checks the issuing agency of a web result. So the warning
  // recovery runs first, and the gate suppresses only when the read answered.
  const officialWarningsBlind = (ctx.state.provenance ?? []).some(
    (entry) => entry.input === "official_warnings" && entry.state === "unavailable",
  );

  if (ctx.state.slot === "morning" && ctx.state.reason === "cron" && ctx.state.quietDay) {
    if (officialWarningsBlind) {
      await ctx.log(
        "compose: quiet gate held — the official warnings read failed; the composer checks the issuing agency",
      );
    } else {
      const gateReason =
        "quiet morning: no demanding email, integration activity, or calendar events";

      if (!ctx.state.dryRun) {
        await markBriefingSuppressed({
          briefingId,
          watermarkAt: new Date(untilIngestedAt),
          gateReason,
        });
      }

      await ctx.log(`compose: suppressed (${gateReason})${ctx.state.dryRun ? " [dryRun]" : ""}`);

      return {
        kind: "done",
        state: ctx.state,
        output: {
          briefingId,
          status: ctx.state.dryRun ? "dry_run" : "suppressed",
          briefingDate,
          slot: ctx.state.slot,
          emailSendId: null,
        },
      };
    }
  }

  const since = ctx.state.sinceIngestedAt ? new Date(ctx.state.sinceIngestedAt) : null;
  const until = new Date(untilIngestedAt);

  const activityWindow = ctx.state.activitySince
    ? { start: new Date(ctx.state.activitySince), end: until }
    : await readBriefingActivityWindow({ userId: ctx.userId, end: until });

  await markBriefingComposing(briefingId);

  let result: Awaited<ReturnType<typeof runBriefingAgent>>;
  let body: ComposedBriefingBody;
  let surfacedDocumentIds: string[] = [];
  let asks: BriefingAskRecord;
  let connectionNotices: BriefingConnectionNotice[] = [];
  // What the composer read, pass by pass, for an audit. The re-prompt pass appends.
  let composerRecord: TranscriptMessage[] = [];

  // One notice per connection, written by the composer; send adds the name and the link.
  const brokenConnections = listStateBrokenConnections(ctx.state);

  // The repairs that the composer's own reads report (ADR-0138). Send builds the account's row
  // from them, so a repair found during composition gets its button in the email.
  const repairsByKey = new Map<string, ChatConnectNudge>();
  let composeRepairs: ChatConnectNudge[];

  // A step does not parse its stored state at load. Parse it here, so a run persisted before
  // ADR-0120 slice 2 gives the composer no loops and no provenance, not an undefined list.
  const {
    loops,
    provenance,
    footprintVerdicts: footprintWeighs,
  } = dailyBriefingStateSchema.parse(ctx.state);

  // The composer reads the verdicts only; the evidence stays in the run state for the audit.
  const footprintVerdicts =
    footprintWeighs === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(footprintWeighs).map(([documentId, weigh]) => [documentId, weigh.verdict]),
        );

  // The user's standing instructions in words (triage slice 4a). A fault can be transient, so the
  // step reads one more time. A second failure goes to the composer as a fact (ADR-0117), so the
  // briefing does not send as if the user had no instructions.
  const standingInstructions = await readStandingInstructionsForCompose(ctx);

  // The start rule carries the asks one time. A failed deadline read is tried again here.
  if (!ctx.state.dryRun) {
    const { carried } = await startAskLedger({
      userId: ctx.userId,
      runId: ctx.runId,
      now: until,
      timezone,
    });

    if (carried > 0)
      await ctx.log(`compose: ${carried} asks of earlier briefings carried as named`);
  }

  const askStandings = await readAskStandings({
    userId: ctx.userId,
    briefingId,
    today: briefingDate,
    timezone,
    exec: db(),
  });

  try {
    const compose = async (
      openAskViolations: readonly OpenAskViolation[],
      missingConnectionNotices: readonly string[],
    ) => {
      const pass = await runBriefingAgent({
        userId: ctx.userId,
        slot: ctx.state.slot,
        recipientFirstName: ctx.state.recipientName ?? null,
        sinceIngestedAt: since,
        untilIngestedAt: until,
        activityWindow,
        briefingDate,
        timezone,
        runId: ctx.runId,
        stepId: "compose",
        attempt: ctx.attempt,
        fence: ctx.fence,
        loops,
        footprintVerdicts,
        dayShape: ctx.state.dayShape,
        calendar: ctx.state.calendar,
        officialWarnings: ctx.state.officialWarnings,
        weather: ctx.state.weather,
        brokenConnections,
        provenance,
        standingInstructions,
        askStandings,
        openAskViolations,
        missingConnectionNotices,
      });

      mergeConnectNudges(repairsByKey, pass.repairs);

      return pass;
    };

    const audit = async (draft: ComposedBriefingBody) => {
      return auditComposedBriefing({
        userId: ctx.userId,
        composed: draft,
        closedLoops: ctx.state.closedLoops,
      });
    };

    result = await compose([], []);
    body = result.briefing;
    composerRecord = result.transcript;

    // Open-ask guard (#1082): one aimed re-prompt, then a downgrade, then failure.
    // The guard may block or drop, never write prose. The connection-notice check shares the
    // re-prompt; a key still without a notice after it gets a bare row, not a failure.
    let violations = await audit(body);
    let missingNotices = missingNoticeKeys(brokenConnections, result.briefing.connectionNotices);

    if (violations.length > 0 || missingNotices.length > 0) {
      await ctx.log(
        `compose: draft 1 rejected — open-ask=${violations.length > 0 ? describeViolations(violations) : "ok"} ` +
          `missing-notices=${missingNotices.join(",") || "none"}`,
      );
      result = await compose(violations, missingNotices);
      body = result.briefing;
      composerRecord = [...composerRecord, ...result.transcript];
      violations = await audit(body);
      missingNotices = missingNoticeKeys(brokenConnections, result.briefing.connectionNotices);
    }

    if (missingNotices.length > 0) {
      await ctx.log(
        `compose: no connection notice for ${missingNotices.join(",")}; send shows a bare row`,
      );
    }

    connectionNotices = keptNotices(brokenConnections, result.briefing.connectionNotices);

    surfacedDocumentIds = uniqueStrings(result.briefing.citedDocumentIds);

    if (violations.length > 0) {
      const downgraded = downgradeOpenAsks(body, violations);

      if (!downgraded) {
        throw new Error(
          `[daily-briefing] open-ask guard blocked compose: ${describeViolations(violations)}`,
        );
      }

      await ctx.log(
        `compose: open-ask guard downgraded draft 2 — ${describeViolations(violations)}`,
      );
      body = { ...body, ...downgraded };
      // Keep only citations that went out, or the next slot hides an untold item.
      surfacedDocumentIds = filterDroppedCitations(result.briefing.citedDocumentIds, violations);
    }

    ({ asks, citedDocumentIds: surfacedDocumentIds } = deliveredWith(body.bodyMarkdown, {
      asks: result.briefing.asks,
      citedDocumentIds: surfacedDocumentIds,
    }));

    if (result.briefing.askProblems.length > 0) {
      await ctx.log(
        `compose: mention limit applied by code — ${result.briefing.askProblems.join(" | ")}`,
      );
    }

    // Keep the same repairs from both passes on the briefing row and the run checkpoint.
    composeRepairs = [...repairsByKey.values()];
    await markBriefingComposed({
      briefingId,
      // One markdown body, no structured sections.
      breakingSummary: body.bodyMarkdown,
      fullBriefing: {
        headline: body.subject,
        sections: [],
        surfacedDocumentIds,
        connectionNotices,
        composeRepairs,
        asks,
      },
      model: result.modelId,
      composeFallback: false,
      // The window end this prose covers, so a resume never skips later docs (#158).
      watermarkAt: until,
    });
  } catch (err) {
    await markBriefingFailed(briefingId);
    throw err;
  }

  await ctx.log(
    `compose: steps=${result.steps} model=${result.modelId} ` +
      `asks=${asks.mentions.map((ask) => `${ask.askId}:${ask.reason}`).join(",") || "none"} let_go=${asks.letGo.join(",") || "none"} reminders_due=${askStandings.filter((s) => s.reminderDue).length} ` +
      `instructions=${describeInstructionsSent(result.standingInstructions)} ` +
      `in=${result.usage.inputTokens ?? 0} out=${result.usage.outputTokens ?? 0} ` +
      `subject="${body.subject}"`,
  );

  return {
    kind: "next",
    state: {
      ...ctx.state,
      composeRepairs,
      composed: {
        subject: body.subject,
        bodyText: body.bodyText,
        bodyMarkdown: body.bodyMarkdown,
        citedDocumentIds: surfacedDocumentIds,
        modelId: result.modelId,
        connectionNotices,
        asks,
      },
    },
    // An audit record only: no briefing step reads `ctx.transcript`, so no later model call
    // gets it as input.
    transcript: [...ctx.transcript, ...storableRecord(ctx.runId, composerRecord)],
    nextStep: "send",
  };
}

/**
 * The composer record, only when it passes the parse that the executor runs before the next
 * step (`parseStoredTranscript`), in the form that the executor stores: `toStoredTranscript`, then
 * `sanitizeToolResult`, then the JSON round trip of the jsonb column. A record that fails would stop
 * `send`, and an audit record must never stop a briefing. So it is dropped, with a log line.
 */
function storableRecord(runId: string, record: TranscriptMessage[]): TranscriptMessage[] {
  try {
    const stored: unknown = JSON.parse(
      JSON.stringify(sanitizeToolResult(toStoredTranscript(record)).value),
    );

    parseStoredTranscript(stored);

    return record;
  } catch (err) {
    logger.warn(
      { err, runId, messages: record.length },
      "[briefing.compose] the composer record fails the transcript parse; it is not stored",
    );

    return [];
  }
}

/** One read of the instructions, and one more after a failure. Each failure is a log line. */
async function readStandingInstructionsForCompose<State extends DailyBriefingOperationState>(
  ctx: StepContext<State>,
): Promise<InstructionsInWordsRead> {
  const first = await readInstructionsInWords(ctx.userId);

  if (first.kind === "loaded") return first;

  await ctx.log(
    `compose: standing instruction read failed, reading again: ${toMessage(first.error)}`,
  );

  const second = await readInstructionsInWords(ctx.userId);

  if (second.kind === "read_failed") {
    await ctx.log(
      `compose: standing instruction read failed again; the composer gets the failure as a fact: ${toMessage(second.error)}`,
    );
  }

  return second;
}

function describeInstructionsSent(sent: StandingInstructionsSent): string {
  switch (sent.kind) {
    case "loaded":
      return `sent:${sent.sent},omitted:${sent.omitted}`;
    case "read_failed":
      return "read_failed";
    default:
      return assertNever(sent, "standing instructions sent");
  }
}

function describeViolations(violations: readonly OpenAskViolation[]): string {
  return violations.map(describeOpenAskViolation).join(" | ");
}

export async function runDailyBriefingSend<State extends DailyBriefingOperationState>(
  ctx: StepContext<State>,
): Promise<StepResult<State>> {
  const state = dailyBriefingStateSchema.parse(ctx.state);
  const { composed, briefingId, briefingDate, untilIngestedAt, timezone } = state;

  if (!composed || !briefingId || !briefingDate || !untilIngestedAt || !timezone) {
    throw new Error("[daily-briefing] send entered without composed output");
  }

  // Check again at send (ADR-0103): a resume reuses old prose, and an object can close
  // after compose. No re-prompt here; downgrade or block. On resume `closedLoops` is
  // empty, so the live `integration_objects` read in the audit catches late merges.
  let body: ComposedBriefingBody = {
    subject: composed.subject,
    bodyText: composed.bodyText,
    bodyMarkdown: composed.bodyMarkdown,
  };

  const sendViolations = await auditComposedBriefing({
    userId: ctx.userId,
    composed: body,
    closedLoops: state.closedLoops,
  });

  let citedDocumentIds = composed.citedDocumentIds;

  if (sendViolations.length > 0) {
    const downgraded = downgradeOpenAsks(body, sendViolations);

    if (!downgraded) {
      await markBriefingFailed(briefingId);
      throw new Error(
        `[daily-briefing] open-ask guard blocked send: ${describeViolations(sendViolations)}`,
      );
    }

    await ctx.log(
      `send: open-ask guard downgraded payload — ${describeViolations(sendViolations)}`,
    );
    body = { ...body, ...downgraded };
    citedDocumentIds = filterDroppedCitations(citedDocumentIds, sendViolations);
  }

  const delivered = deliveredWith(body.bodyMarkdown, { asks: composed.asks, citedDocumentIds });

  // Dry run: skip Resend. The `composed` row is what to inspect.
  if (state.dryRun) {
    await ctx.log("send: skipped (dryRun)");

    return {
      kind: "done",
      state: ctx.state,
      output: {
        emailSendId: null,
        status: "dry_run" as const,
        briefingDate,
        briefingId,
        slot: state.slot,
      },
    };
  }

  const claimed = await claimDraftAsks({
    userId: ctx.userId,
    briefingId,
    today: parseLocalDateKey(briefingDate),
    timezone,
    record: delivered.asks,
  });

  // Another slot used a reminder or told the news. Gather sees the same change and composes again.
  if (!claimed) {
    await ctx.log("send: the ask record changed after the compose; composing again");

    return { kind: "next", state: ctx.state, nextStep: "gather" };
  }

  const attempt: BriefingSendAttempt = {
    at: new Date().toISOString(),
    headline: body.subject,
    bodyMarkdown: body.bodyMarkdown,
    surfacedDocumentIds: delivered.citedDocumentIds,
    asks: delivered.asks,
  };

  const idempotencyKey = `briefing:${ctx.userId}:${briefingDate}:${state.slot}`;

  // `@alfred/mailer` owns all styling; the model only writes markdown.
  const webOrigin = serverEnv().CORS_ORIGIN.replace(/\/$/, "");
  const apiOrigin = serverEnv().BETTER_AUTH_URL.replace(/\/$/, "");

  // A checkpoint can resume directly at send. Recheck each need here, even for reused prose.
  const rows = listStateBrokenConnections(state, state.composeRepairs);
  const current = await currentConnectionRows(ctx.userId, rows);

  const blockRows = toBlockRows(
    current.rows,
    composed.connectionNotices.filter((notice) => !current.changed.has(notice.key)),
    apiOrigin,
  );

  const html = await renderBriefingEmail({
    content: body.bodyMarkdown,
    createdAt: attempt.at,
    timezone,
    logoUrl: emailLogoUrl(webOrigin),
    previewText: body.subject,
    // Link to the day's full briefing (ADR-0049), not to chat.
    ctaUrl: `${webOrigin}/briefings/${briefingDate}`,
    ctaLabel: "View full briefing",
    blockRows,
  });

  const result = await send({
    userId: ctx.userId,
    kind: state.slot === "morning" ? "briefing" : "evening_recap",
    idempotencyKey,
    subject: body.subject,
    html,
    text: appendBlockText(body.bodyText, blockRows),
    payload: {
      briefingId,
      briefingDate,
      slot: state.slot,
      timezone,
      reason: state.reason,
      attempt,
    },
  });

  await ctx.log(
    `send: status=${result.status} emailSendId=${result.emailSendId}` +
      (result.status === "sent" && result.providerMessageId
        ? ` resend=${result.providerMessageId}`
        : ""),
  );

  if (result.status === "failed") {
    // With no answer from the provider, the email can be out. The row stays `composed`, so a later
    // run sends the same prose with the same key and learns what happened.
    if (!result.outcomeUnknown) await markBriefingFailed(briefingId);
    throw new Error(`[daily-briefing] send failed: ${result.error}`);
  }

  if (result.accepted === null) {
    throw new Error(
      "[daily-briefing] another request sends this briefing now; no delivery is proved",
    );
  }

  // The provider can have accepted an earlier request of this briefing. Record that version.
  const stored = acceptedPayloadSchema.safeParse(result.accepted);
  const accepted = stored.success ? stored.data.attempt : attempt;

  const gateReason =
    state.slot === "evening"
      ? "evening slot always sends"
      : state.reason !== "cron"
        ? `${state.reason} run bypasses morning suppression`
        : "demanding signal present";

  await markBriefingSent({
    briefingId,
    emailSendId: result.emailSendId,
    watermarkAt: new Date(untilIngestedAt),
    gateReason,
    accepted,
  });

  return {
    kind: "done",
    state: ctx.state,
    output: {
      emailSendId: result.emailSendId,
      status: result.status,
      briefingDate,
      briefingId,
      slot: state.slot,
    },
  };
}

/** Keep unknown repairs. If just one need cleared, its old notice can no longer describe the row. */
async function currentConnectionRows(userId: string, rows: BrokenConnection[]) {
  const checks = new Map<BrokenConnection, RepairCheckItem>();

  for (const row of rows) {
    if (row.kind === "composed") {
      checks.set(row, { action: "connect", integrations: [row.integration] });
    }

    if (row.kind !== "credential") continue;

    for (const { fact, repair } of row.facts) {
      const integration =
        fact.kind === "input"
          ? fact.entry.recovery.integration
          : fact.kind === "delivery"
            ? fact.alert.integration
            : fact.kind === "mcp"
              ? "mcp"
              : fact.integration;

      checks.set(fact, {
        action: "reconnect",
        integrations: [integration],
        target: repair.target,
        needs: [repair.need],
      });
    }
  }

  const changed = new Set<string>();

  if (!checks.size) return { rows, changed };

  const states = await checkRepairs(userId, [...checks.values()]).catch((err: unknown) => {
    logger.warn({ err, userId }, "[briefing.send] could not verify repairs");

    return [];
  });

  const resolved = new Set(
    [...checks.keys()].filter((_, i) => states[i] === "usable" || states[i] === "gone"),
  );

  const kept: BrokenConnection[] = [];

  for (const row of rows) {
    if (resolved.has(row)) continue;

    if (row.kind !== "credential") {
      kept.push(row);
      continue;
    }

    const facts = row.facts.filter(({ fact }) => !resolved.has(fact));

    if (facts.length !== row.facts.length) changed.add(row.key);

    if (facts.length) kept.push({ ...row, facts });
  }

  return { rows: kept, changed };
}

/**
 * One row per broken connection, below the prose (ADR-0100 amendment 2026-10-28, revised). The
 * composer wrote the words; the code owns the name and the link, so a key with no notice still
 * gets a bare row and cannot be dropped. The link is the banner's repair route on the API origin,
 * and a row with no repair route has no link.
 */
function toBlockRows(
  connections: readonly BrokenConnection[],
  notices: readonly BriefingConnectionNotice[],
  apiOrigin: string,
): BriefingBlockRow[] {
  const textByKey = new Map(notices.map((notice) => [notice.key, notice.text]));

  return connections.map((connection) => {
    const repairPath = brokenConnectionRepairPath(connection);

    return {
      key: connection.key,
      name: connection.name,
      text: textByKey.get(connection.key) ?? null,
      action:
        repairPath === null
          ? null
          : { label: `Reconnect ${connection.name}`, url: `${apiOrigin}${repairPath}` },
    };
  });
}

/** The same rows, for the plain-text part. */
function appendBlockText(bodyText: string, rows: readonly BriefingBlockRow[]): string {
  if (rows.length === 0) return bodyText;

  const lines = rows.map((row) => {
    const text = row.text ?? `${row.name}.`;

    return row.action === null ? text : `${text} ${row.action.label}: ${row.action.url}`;
  });

  return [bodyText, "", ...lines].join("\n");
}

/** Every row the state carries: the alerts, then each input the user can reconnect. */
function listStateBrokenConnections(
  state: DailyBriefingOperationState,
  foundRepairs: readonly ChatConnectNudge[] = [],
): BrokenConnection[] {
  return listBrokenConnections(
    stateBrokenConnections(state),
    blockingProvenance(state.provenance ?? []),
    foundRepairs,
  );
}

/** The broken set the state carries. A run from before a field reads that field as none. */
function stateBrokenConnections(state: DailyBriefingOperationState): BriefingBrokenConnections {
  return {
    integrations: state.brokenConnections ?? [],
    mcp: state.brokenMcpConnections ?? [],
  };
}

/** Keys the composer wrote no notice for. */
function missingNoticeKeys(
  connections: readonly BrokenConnection[],
  notices: readonly BriefingConnectionNotice[],
): string[] {
  const written = new Set(notices.map((notice) => notice.key));

  return connections.map((connection) => connection.key).filter((key) => !written.has(key));
}

/** The first notice per listed key. A key the prompt did not list is dropped. */
function keptNotices(
  connections: readonly BrokenConnection[],
  notices: readonly BriefingConnectionNotice[],
): BriefingConnectionNotice[] {
  const listed = new Set(connections.map((connection) => connection.key));
  const seen = new Set<string>();

  return notices.filter((notice) => {
    if (!listed.has(notice.key) || seen.has(notice.key)) return false;

    seen.add(notice.key);

    return true;
  });
}

/**
 * Order-free comparison of the exact facts the composer reads. A stable connection id does not
 * imply a stable diagnosis, label, or repair: any changed fact needs fresh prose.
 */
function sameBrokenFacts(a: BriefingBrokenConnections, b: BriefingBrokenConnections): boolean {
  // The input rows are not part of this comparison: the stored statements are reused as stored.
  const left = listBrokenConnections(a, []);

  const right = new Map(
    listBrokenConnections(b, []).map((connection) => [
      connection.key,
      describeBrokenConnection(connection),
    ]),
  );

  return (
    left.length === right.size &&
    left.every((connection) => right.get(connection.key) === describeBrokenConnection(connection))
  );
}

function brokenKeys(broken: BriefingBrokenConnections): string[] {
  return listBrokenConnections(broken, []).map((connection) => connection.key);
}

function brokenList(broken: BriefingBrokenConnections): string {
  const keys = brokenKeys(broken);

  return keys.length === 0 ? "none" : keys.join(",");
}

function uniqueStrings(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  for (const value of values) {
    const trimmed = value.trim();

    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }

  return out;
}

function pickFirstName(name: string | null): string | null {
  if (!name) return null;
  const first = name.trim().split(/\s+/)[0];

  return first || null;
}
