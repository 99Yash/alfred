import { db } from "@alfred/db";
import { workflowRevisions, workflows } from "@alfred/db/schemas";
import { workflowTriggerSchema, type WorkflowTrigger } from "@alfred/contracts";
import { and, eq, sql } from "drizzle-orm";
import { getWorkflow, startRunInTx } from "@alfred/assistant/execution";
import { syncModuleSchedules } from "./module-schedules";
import { computeNextRunAt, latestDueInstant, resolveWorkflowTimezone } from "./scheduling";
import { logger } from "@alfred/logging";

/**
 * One tick of the workflow dispatcher (ADR-0027), the only cron dispatch (workflows.md §4). It
 * first makes the rows of registered modules agree with the settings. Then, for up to `BATCH` due
 * rows:
 *  1. In one transaction, CAS-advance `next_run_at` and create the pending occurrence.
 *  2. After commit, enqueue. If that fails, the recovery sweep finds the pending row.
 */
const BATCH = 100;

/**
 * A new built-in revision waits this long before its first dispatch. During a deploy the previous
 * server's agent worker can still take a run from the queue. It does not know a new module, so it
 * fails the run, and that day has no briefing. The wait is longer than the time that the previous
 * server stays up.
 */
export const NEW_REVISION_HOLD_MS = 10 * 60 * 1000;

export interface TickResult {
  scanned: number;
  enqueued: number;
  raced: number;
  /** The module had nothing to start for this instant (`cron.start` returned null). */
  skipped: number;
  /** Broken cron expressions, apart from `raced` so alerts skip normal contention. */
  invalid: number;
  failed: number;
}

export interface TickDependencies {
  startRunInTx?: typeof startRunInTx;
}

interface DueRow {
  id: string;
  slug: string;
  userId: string;
  brief: string | null;
  trigger: WorkflowTrigger;
  nextRunAt: Date;
  publishedRevisionId: string | null;
  isBuiltin: boolean;
}

export async function dispatchDueCronWorkflows(
  now: Date = new Date(),
  dependencies: TickDependencies = {},
): Promise<TickResult> {
  await syncModuleSchedules({ exec: db(), now });
  const due = await selectDueRows(now);

  let enqueued = 0;
  let raced = 0;
  let skipped = 0;
  let invalid = 0;
  let failed = 0;

  for (const row of due) {
    try {
      const result = await dispatchOne(row, now, dependencies);

      if (result === "enqueued") enqueued++;
      else if (result === "raced") raced++;
      else if (result === "skipped") skipped++;
      else invalid++;
    } catch (err) {
      failed++;
      logger.warn({ err }, `[workflows:tick] failed for workflow=${row.slug} (${row.id})`);
    }
  }

  if (due.length > 0) {
    logger.info(
      `[workflows:tick] scanned=${due.length} enqueued=${enqueued} raced=${raced} skipped=${skipped} invalid=${invalid} failed=${failed}`,
    );
  }

  return { scanned: due.length, enqueued, raced, skipped, invalid, failed };
}

async function selectDueRows(now: Date): Promise<DueRow[]> {
  // `workflows_next_run_at_idx` is a partial index over exactly this WHERE.
  const rows = await db()
    .select({
      id: workflows.id,
      slug: workflows.slug,
      userId: workflows.userId,
      brief: workflows.brief,
      trigger: workflows.trigger,
      nextRunAt: workflows.nextRunAt,
      publishedRevisionId: workflows.publishedRevisionId,
      isBuiltin: workflows.isBuiltin,
    })
    .from(workflows)
    .leftJoin(workflowRevisions, eq(workflowRevisions.id, workflows.publishedRevisionId))
    .where(
      and(
        eq(workflows.status, "active"),
        sql`${workflows.blocked} IS NULL`,
        sql`${workflows.trigger}->>'kind' = 'cron'`,
        sql`${workflows.nextRunAt} <= ${now.toISOString()}`,
        // `IS NOT TRUE` keeps a row with no revision, which `dispatchOne` reports.
        sql`(${workflows.isBuiltin} AND ${workflowRevisions.createdAt} > ${new Date(
          now.getTime() - NEW_REVISION_HOLD_MS,
        ).toISOString()}) IS NOT TRUE`,
      ),
    )
    .orderBy(workflows.nextRunAt)
    .limit(BATCH);

  const due: DueRow[] = [];

  for (const row of rows) {
    if (!row.nextRunAt) continue;

    const trigger = workflowTriggerSchema.safeParse(row.trigger);

    if (!trigger.success) {
      logger.warn(
        `[workflows:tick] invalid trigger for workflow=${row.slug} (${row.id}); pausing partial-index entry: ${trigger.error.message}`,
      );
      await db()
        .update(workflows)
        .set({ nextRunAt: null })
        .where(and(eq(workflows.id, row.id), eq(workflows.nextRunAt, row.nextRunAt)));
      continue;
    }

    due.push({ ...row, trigger: trigger.data, nextRunAt: row.nextRunAt });
  }

  return due;
}

async function dispatchOne(
  row: DueRow,
  now: Date,
  dependencies: TickDependencies,
): Promise<"enqueued" | "raced" | "skipped" | "invalid"> {
  // A slug can belong to a user row, so `isBuiltin` decides if the module of the slug runs.
  const wf = row.isBuiltin ? getWorkflow(row.slug) : undefined;
  const revisionId = row.publishedRevisionId;

  // Activation and the seeder each set it, so a due row without one is a broken row. The row stays
  // due, so each tick counts it as failed until it is repaired.
  if (!revisionId) {
    throw new Error(`[workflows:tick] workflow=${row.slug} (${row.id}) has no published revision`);
  }

  const timezone = await resolveWorkflowTimezone(row.userId, row.trigger);

  // A module's run covers all the time since its last one, so a late row starts only its newest
  // instant. A user workflow with an old `next_run_at` replays each missed period, one per tick:
  // its next instant is from the old one, not from now. Activation re-primes from now.
  const newNext = computeNextRunAt(row.trigger, { from: wf ? now : row.nextRunAt, timezone });

  if (!newNext) {
    logger.warn(
      `[workflows:tick] cron-parser returned null for workflow=${row.slug} (${row.id}); pausing partial-index entry`,
    );
    // Null drops the row from the index until the user fixes the schedule.
    await db()
      .update(workflows)
      .set({ nextRunAt: null })
      .where(and(eq(workflows.id, row.id), eq(workflows.nextRunAt, row.nextRunAt)));

    return "invalid";
  }

  const scheduledFor =
    wf && row.trigger.kind === "cron"
      ? latestDueInstant(row.trigger, { after: row.nextRunAt, now, timezone })
      : row.nextRunAt;

  const scheduledForIso = scheduledFor.toISOString();

  const occurrence = {
    kind: "cron",
    workflowId: row.id,
    revisionId,
    scheduledFor: scheduledForIso,
  } as const;

  let unclaimed: "raced" | "skipped" = "raced";

  // Claim, run row, and enqueue are one operation. A racing worker gets `null`.
  // `once` blocks a retried tick from adding a second job for the run of one instant.
  const claimed = await (dependencies.startRunInTx ?? startRunInTx)({
    claim: async (tx) => {
      // CAS from the instant we selected; a racing worker updates 0 rows.
      const updated = await tx
        .update(workflows)
        .set({ nextRunAt: newNext, lastScheduledAt: scheduledFor })
        .where(and(eq(workflows.id, row.id), eq(workflows.nextRunAt, row.nextRunAt)))
        .returning({ id: workflows.id });

      if (updated.length === 0) return null;

      const start = wf?.cron?.start
        ? await wf.cron.start({ userId: row.userId, scheduledFor, now, timezone, exec: tx })
        : { brief: row.brief ?? undefined };

      if (!start) {
        // The transaction still commits the new `next_run_at`, so the instant is used up.
        unclaimed = "skipped";

        return null;
      }

      return {
        userId: row.userId,
        workflowSlug: row.slug,
        workflowRevisionId: revisionId,
        ...start,
        occurrence,
        trigger: { kind: "cron", scheduledFor: scheduledForIso },
      };
    },
    enqueue: "once",
  });

  return claimed ? "enqueued" : unclaimed;
}
