import { workflowTriggerSchema, type WorkflowTrigger } from "@alfred/contracts";
import { isDeepStrictEqual } from "node:util";
import { db, type DbTransaction } from "@alfred/db";
import { workflows, type Workflow as WorkflowRow } from "@alfred/db/schemas";
import { logger } from "@alfred/logging";
import { settings, type UserSettings } from "@alfred/assistant/settings";
import { listSeededWorkflows, type Workflow } from "@alfred/assistant/execution";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { computeNextRunAt, isFireOf, resolveWorkflowTimezone } from "./scheduling";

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

/** The schedule fields that the settings decide. */
type ModuleSchedule = Pick<WorkflowRow, "status" | "trigger" | "nextRunAt">;

export type ModuleScheduleRow = ModuleSchedule &
  Pick<WorkflowRow, "id" | "userId" | "lastScheduledAt">;

/**
 * Make each cron row of a registered module agree with the user's settings (workflows.md §4):
 * `status` from the module's flag (always active for an implicit module), `trigger` from the user's
 * hour, and `next_run_at` from both and the user's zone. The settings are the source, and the row is
 * the copy that `workflows.tick` finds due rows from.
 *
 * Call it in the transaction of each settings write that can move a schedule. The seeder calls it
 * at the take-over and at sign-up.
 */
export async function syncModuleSchedules(opts: {
  /** A transaction, because the row locks must hold until the write commits. */
  exec: DbTransaction;
  userId: string;
  now?: Date;
}): Promise<void> {
  const { exec, userId, now } = opts;

  const modules = new Map(
    listSeededWorkflows().flatMap((wf) => (wf.trigger.kind === "cron" ? [[wf.slug, wf]] : [])),
  );

  if (modules.size === 0) return;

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
        eq(workflows.userId, userId),
        eq(workflows.isBuiltin, true),
        ne(workflows.status, "archived"),
        inArray(workflows.slug, [...modules.keys()]),
      ),
    )
    .orderBy(asc(workflows.id))
    .for("update");

  // Bound after the locks: a settings write that held them has committed, so this read sees it.
  const userSettings = settings({ userId, exec });

  for (const row of rows) {
    const wf = modules.get(row.slug);

    if (wf) await syncLockedModuleRow({ row, wf, userSettings, exec, now: now ?? new Date() });
  }
}

/**
 * Sync the rows of every user, each in its own transaction. This is only a repair: during a deploy
 * the previous server can write a setting and not sync the row.
 */
export async function syncAllModuleSchedules(signal: AbortSignal): Promise<void> {
  const owners = await db()
    .selectDistinct({ userId: workflows.userId })
    .from(workflows)
    .where(eq(workflows.isBuiltin, true));

  for (const { userId } of owners) {
    if (signal.aborted) return;

    try {
      await db().transaction((tx) => syncModuleSchedules({ userId, exec: tx }));
    } catch (err) {
      // One user's failure must not stop the others.
      logger.error({ err }, `[workflows:schedules] sync failed for user=${userId}`);
    }
  }
}

/** Sync one row that the caller locked in `exec`. Writes only a changed row. Returns the result. */
export async function syncLockedModuleRow(args: {
  row: ModuleScheduleRow;
  wf: Workflow<unknown>;
  userSettings: UserSettings;
  exec: DbTransaction;
  now: Date;
}): Promise<ModuleSchedule> {
  const { row, wf, userSettings, exec, now } = args;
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

  if (!same) {
    await exec
      .update(workflows)
      .set({ status, trigger, nextRunAt, rowVersion: sql`${workflows.rowVersion} + 1` })
      .where(eq(workflows.id, row.id));
  }

  return { status, trigger, nextRunAt };
}

async function nextRunFor(args: {
  row: ModuleScheduleRow;
  status: string;
  trigger: WorkflowTrigger;
  userSettings: UserSettings;
  now: Date;
}): Promise<Date | null> {
  const { row, status, trigger, userSettings, now } = args;

  if (status !== "active") return null;

  const timezone = await resolveWorkflowTimezone(row.userId, trigger, userSettings);

  // A due instant of the current schedule is owed, and the tick claims it. A due instant of a
  // schedule that the user replaced is not: the new schedule starts from now.
  if (row.nextRunAt && row.nextRunAt <= now && isFireOf(trigger, row.nextRunAt, timezone)) {
    return row.nextRunAt;
  }

  const firstSchedule = row.status === "active" && !row.nextRunAt && !row.lastScheduledAt;
  const from = firstSchedule ? new Date(now.getTime() - FIRST_SCHEDULE_LOOKBACK_MS) : now;

  return computeNextRunAt(trigger, { from, timezone });
}
