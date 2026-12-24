import { workflowTriggerSchema, type WorkflowTrigger } from "@alfred/contracts";
import { isDeepStrictEqual } from "node:util";
import { workflows } from "@alfred/db/schemas";
import { logger } from "@alfred/logging";
import { settings, type UserSettings } from "@alfred/assistant/settings";
import {
  listSeededWorkflows,
  type AgentDbExecutor,
  type Workflow,
} from "@alfred/assistant/execution";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { computeNextRunAt, resolveWorkflowTimezone } from "./scheduling";

/**
 * The first schedule of a module's row starts this far back. The hourly and daily ticks that the
 * row replaced did not fire on the hour, so at the upgrade an instant of the last hour can still be
 * owed. `cron.start` refuses it when the work is done.
 */
const FIRST_SCHEDULE_LOOKBACK_MS = 60 * 60 * 1000;

/** The module's trigger with the user's own schedule in it. */
export async function moduleTriggerFor(
  wf: Workflow<unknown>,
  userSettings: UserSettings,
): Promise<WorkflowTrigger> {
  if (wf.trigger.kind !== "cron" || !wf.cron?.schedule) return wf.trigger;

  return { ...wf.trigger, schedule: await wf.cron.schedule(userSettings) };
}

interface ModuleRow {
  id: string;
  slug: string;
  userId: string;
  status: string;
  trigger: WorkflowTrigger;
  nextRunAt: Date | null;
  lastScheduledAt: Date | null;
}

/**
 * Make each cron row of a registered module agree with the user's settings (workflows.md §4):
 * `status` from the module's flag (always active for an implicit module), `trigger` from the user's hour, and `next_run_at` from both and
 * the user's zone. The settings are the source, and the row is the copy that `workflows.tick`
 * dispatches from. Writes only a row that changed.
 *
 * The seeder calls it at boot and at sign-up, and the preference mutators call it in the
 * transaction of the change. `workflows.tick` calls it first for all users. Thus a write from any
 * other path, such as the previous server during a deploy, is in effect before the next dispatch.
 */
export async function syncModuleSchedules(opts: {
  exec: AgentDbExecutor;
  /** Absent: every user. */
  userId?: string;
  now?: Date;
}): Promise<void> {
  const { exec, userId, now = new Date() } = opts;

  const modules = new Map(
    listSeededWorkflows().flatMap((wf) => (wf.trigger.kind === "cron" ? [[wf.slug, wf]] : [])),
  );

  if (modules.size === 0) return;

  // The rows come before the settings. A change of the settings after this read also moves
  // `next_run_at`, and the guard in `syncRow` then skips the row.
  const rows = await exec
    .select({
      id: workflows.id,
      slug: workflows.slug,
      userId: workflows.userId,
      status: workflows.status,
      trigger: workflows.trigger,
      nextRunAt: workflows.nextRunAt,
      lastScheduledAt: workflows.lastScheduledAt,
    })
    .from(workflows)
    .where(
      and(
        eq(workflows.isBuiltin, true),
        ne(workflows.status, "archived"),
        inArray(workflows.slug, [...modules.keys()]),
        userId === undefined ? undefined : eq(workflows.userId, userId),
      ),
    );

  for (const [owner, ownRows] of Map.groupBy(rows, (row) => row.userId)) {
    try {
      const userSettings = settings({ userId: owner, exec });

      for (const row of ownRows) {
        const wf = modules.get(row.slug);

        if (wf) await syncRow(row, wf, userSettings, exec, now);
      }
    } catch (err) {
      // One user's failure must not stop the tick of the others.
      if (userId !== undefined) throw err;
      logger.error({ err }, `[workflows:schedules] sync failed for user=${owner}`);
    }
  }
}

async function syncRow(
  row: ModuleRow,
  wf: Workflow<unknown>,
  userSettings: UserSettings,
  exec: AgentDbExecutor,
  now: Date,
): Promise<void> {
  const flag = wf.cron?.flag;
  let { status } = row;

  if (flag) status = (await userSettings.flags())[flag] ? "active" : "paused";
  else if (wf.implicit) status = "active";

  const trigger = await moduleTriggerFor(wf, userSettings);
  const nextRunAt = await nextRunFor({ row, status, trigger, userSettings, now });

  const same =
    status === row.status &&
    nextRunAt?.getTime() === row.nextRunAt?.getTime() &&
    isDeepStrictEqual(trigger, workflowTriggerSchema.safeParse(row.trigger).data);

  if (same) return;

  await exec
    .update(workflows)
    .set({ status, trigger, nextRunAt, rowVersion: sql`${workflows.rowVersion} + 1` })
    .where(
      and(
        eq(workflows.id, row.id),
        // A tick that claimed the instant after our read moved this. Do not move it back.
        row.nextRunAt ? eq(workflows.nextRunAt, row.nextRunAt) : isNull(workflows.nextRunAt),
      ),
    );
}

async function nextRunFor(args: {
  row: ModuleRow;
  status: string;
  trigger: WorkflowTrigger;
  userSettings: UserSettings;
  now: Date;
}): Promise<Date | null> {
  const { row, status, trigger, userSettings, now } = args;

  if (status !== "active") return null;

  // A due instant belongs to the tick.
  if (row.nextRunAt && row.nextRunAt <= now) return row.nextRunAt;

  const firstSchedule = row.status === "active" && !row.nextRunAt && !row.lastScheduledAt;
  const from = firstSchedule ? new Date(now.getTime() - FIRST_SCHEDULE_LOOKBACK_MS) : now;

  return computeNextRunAt(trigger, {
    from,
    timezone: await resolveWorkflowTimezone(row.userId, trigger, userSettings),
  });
}
