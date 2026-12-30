import {
  BRIEFING_WORKFLOW_SLUGS,
  CODE_RUN_TOOL,
  type BriefingSlot,
  type FeatureFlagId,
} from "@alfred/contracts";
import type { z } from "zod";
import { isEmailableUser } from "@alfred/assistant/delivery";
import type { Workflow } from "@alfred/assistant/execution";
import { settings } from "@alfred/assistant/settings";
import { inZone } from "@alfred/assistant/time";
import { BRIEFING_PROMPTS } from "./agent/prompt";
import {
  DEFAULT_BRIEFING_DELIVERY_HOUR,
  DEFAULT_BRIEFING_EVENING_HOUR,
  resolveBriefingPreferences,
  type BriefingPreferences,
} from "./preferences";
import { failBriefingForRun, getBriefingByUserDateSlot, hasLiveBriefingRun } from "./store";
import { briefingRunRequest, briefingWorkflowInputSchema } from "./workflow-input";
import {
  dailyBriefingStateSchema,
  runDailyBriefingCompose,
  runDailyBriefingGather,
  runDailyBriefingSend,
  type DailyBriefingOperationState,
} from "./workflow-operations";

type BriefingWorkflow = Workflow<
  DailyBriefingOperationState,
  string,
  unknown,
  z.output<typeof briefingWorkflowInputSchema>
>;

/** The one row that held both slots until 2026-12-22. Its runs can still finish. */
const LEGACY_DAILY_BRIEFING_WORKFLOW_SLUG = "daily-briefing";

/** A morning briefing that is this late does not start (owner, 2026-12-24). */
const MORNING_MAX_LATE_MS = 3 * 60 * 60 * 1000;

/** What differs between the two briefings. All else is one definition. */
const SLOTS = {
  morning: {
    name: "Morning briefing",
    description:
      "Your schedule, priorities, and key updates, each morning. A quiet morning sends nothing.",
    flag: "morningBriefing",
    defaultHour: DEFAULT_BRIEFING_DELIVERY_HOUR,
    hour: (prefs) => prefs.deliveryHour,
    maxLateMs: MORNING_MAX_LATE_MS,
    // From the evening hour the day belongs to the recap, also when the recap is off. With the
    // evening hour at or before the morning hour, the limit would stop every morning briefing.
    closesAtHour: (prefs) => (prefs.eveningHour > prefs.deliveryHour ? prefs.eveningHour : null),
  },
  evening: {
    name: "Evening recap",
    description: "What got done today and what is still open, each evening.",
    flag: "eveningRecap",
    defaultHour: DEFAULT_BRIEFING_EVENING_HOUR,
    hour: (prefs) => prefs.eveningHour,
    maxLateMs: null,
    closesAtHour: () => null,
  },
} satisfies Record<
  BriefingSlot,
  {
    name: string;
    description: string;
    flag: FeatureFlagId;
    defaultHour: number;
    hour: (prefs: BriefingPreferences) => number;
    /** A scheduled run does not start this long after its instant. Null: no such limit. */
    maxLateMs: number | null;
    /** The local hour from which a scheduled run is too late to start. Null: the end of the day. */
    closesAtHour: (prefs: BriefingPreferences) => number | null;
  }
>;

const dailyAt = (hour: number) => `0 ${hour} * * *`;

/**
 * The briefing definition for one slot (owner, 2026-12-22: the morning briefing and the evening
 * recap are two workflow rows, so the owner controls each one).
 */
function briefingWorkflow(slot: BriefingSlot): BriefingWorkflow {
  const own = SLOTS[slot];

  return {
    slug: BRIEFING_WORKFLOW_SLUGS[slot],
    name: own.name,
    description: own.description,
    definitionVersion: 6,
    definitionTools: [
      CODE_RUN_TOOL,
      "alfred.notes.find",
      "alfred.notes.get",
      "alfred.notes.list",
      "alfred.outputs.list",
      "alfred.activity.list",
      "alfred.record.find",
      "alfred.record.get",
      "alfred.instructions.list",
      "alfred.todos.list",
      "alfred.run.scratch.read",
      "system.read_user_context",
      "integrations.contacts.search",
      "integrations.contacts.list",
      "integrations.contacts.get",
      "integrations.vercel.listProjects",
      "integrations.vercel.listDeployments",
      "integrations.web.search",
      "integrations.web.fetch",
      "integrations.calendar.refresh",
      "integrations.weather.forecast",
      "integrations.weather.warnings",
      "mcp.list_tools",
      "mcp.inspect_tool",
      "mcp.call",
    ],
    definitionPrompts: BRIEFING_PROMPTS,
    trigger: { kind: "cron", schedule: dailyAt(own.defaultHour) },
    cron: {
      flag: own.flag,
      async schedule(userSettings) {
        return dailyAt(own.hour(await resolveBriefingPreferences(userSettings)));
      },
      async start({ userId, scheduledFor, now, timezone, exec }) {
        if (!(await isEmailableUser(userId, exec))) return null;

        const zone = inZone(timezone);
        const briefingDate = zone.day(scheduledFor);

        // After downtime, a briefing for a past day is stale. The next one covers its window,
        // because the watermark did not move.
        if (briefingDate !== zone.day(now)) return null;

        const lateMs = now.getTime() - scheduledFor.getTime();

        if (own.maxLateMs !== null && lateMs >= own.maxLateMs) return null;

        const prefs = await resolveBriefingPreferences(settings({ userId, exec }));
        const closesAtHour = own.closesAtHour(prefs);

        if (closesAtHour !== null && zone.hour(now) >= closesAtHour) return null;

        const existing = await getBriefingByUserDateSlot(userId, briefingDate, slot, exec);

        // A later hour in settings makes a second instant on one day, and the user can run a
        // briefing before its hour. Only a `failed` or `composed` row still owes a mail.
        if (existing && existing.status !== "failed" && existing.status !== "composed") return null;

        const live = await hasLiveBriefingRun({
          userId,
          briefingDate,
          slot,
          workflowSlugs: [BRIEFING_WORKFLOW_SLUGS[slot], LEGACY_DAILY_BRIEFING_WORKFLOW_SLUG],
          exec,
        });

        if (live) return null;

        return briefingRunRequest({ slot, briefingDate, reason: "cron" });
      },
    },
    supersedes: { slug: LEGACY_DAILY_BRIEFING_WORKFLOW_SLUG, state: { slot } },
    initialStep: "gather",
    stateSchema: dailyBriefingStateSchema,
    inputSchema: briefingWorkflowInputSchema,
    // A throw outside a step's `markBriefingFailed`, the lease backstop, and a cancel all end the run
    // here. The row must not stay live, or it blocks every retry for the day (SM-11).
    closure: {
      kind: "client",
      async onTerminal(ctx) {
        await failBriefingForRun({ userId: ctx.userId, runId: ctx.runId });
      },
    },
    initialState({ input: parsed }) {
      return {
        slot,
        reason: parsed.reason,
        dryRun: parsed.dryRun,
        briefingDate: parsed.briefingDate,
        closedLoops: [],
        loops: [],
        composeRepairs: [],
      };
    },
    steps: {
      gather: { id: "gather", run: runDailyBriefingGather },
      compose: { id: "compose", run: runDailyBriefingCompose },
      send: { id: "send", run: runDailyBriefingSend },
    },
  };
}

export const morningBriefingWorkflow = briefingWorkflow("morning");

export const eveningRecapWorkflow = briefingWorkflow("evening");

/** Resumes a run that the one-row briefing started. The slot is in the run's persisted state. */
export const legacyDailyBriefingWorkflow: BriefingWorkflow = {
  ...morningBriefingWorkflow,
  slug: LEGACY_DAILY_BRIEFING_WORKFLOW_SLUG,
  name: "Daily briefing",
  resumeOnly: true,
  trigger: { kind: "manual" },
  cron: undefined,
  supersedes: undefined,
};
