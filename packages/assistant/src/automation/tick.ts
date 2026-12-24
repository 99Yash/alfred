import { db, type DbTransaction } from "@alfred/db";
import { workflowRevisions, workflows, type Workflow as WorkflowRow } from "@alfred/db/schemas";
import { workflowTriggerSchema } from "@alfred/contracts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { getWorkflow, startRunInTx } from "@alfred/assistant/execution";
import { settings } from "@alfred/assistant/settings";
import { syncLockedModuleRow } from "./module-schedules";
import { computeNextRunAt, latestDueInstant, resolveWorkflowTimezone } from "./scheduling";
import { logger } from "@alfred/logging";

/**
 * One tick of the workflow dispatcher (ADR-0027), the only cron dispatch (workflows.md §4). For up
 * to `BATCH` due rows:
 *  1. In one transaction, lock the row, make the row of a registered module agree with the
 *     settings, advance `next_run_at`, and create the pending occurrence.
 *  2. After commit, enqueue. If that fails, the recovery sweep finds the pending row.
 */
const BATCH = 100;

/**
 * A new built-in revision waits this long before its first dispatch. During a deploy the previous
 * server's agent worker can still take a run from the queue. It does not know a new module, so it
 * fails the run, and that day has no briefing. The wait is an estimate: the time that two servers
 * overlap is a Railway setting, and no code here checks it.
 */
export const NEW_REVISION_HOLD_MS = 10 * 60 * 1000;

export interface TickResult {
  scanned: number;
  enqueued: number;
  raced: number;
  /** The settings moved the instant, or the module had nothing to start for it. */
  skipped: number;
  /** Broken triggers and cron expressions, apart from `raced` so alerts skip normal contention. */
  invalid: number;
  failed: number;
}

export interface TickOptions {
  /** Read again after each row lock, so a slow tick does not start a run past its limit. */
  clock?: () => Date;
  /** Dispatch only the rows of this user, for a diagnostic. Absent: every user. */
  userId?: string;
  /** A test replaces it to fail the enqueue after the commit. */
  startRunInTx?: typeof startRunInTx;
}

type DueRow = Pick<WorkflowRow, "id" | "slug"> & { nextRunAt: Date };

type DispatchOutcome = "enqueued" | "raced" | "skipped" | "invalid";

export async function dispatchDueCronWorkflows({
  clock = () => new Date(),
  userId,
  startRunInTx: start = startRunInTx,
}: TickOptions = {}): Promise<TickResult> {
  const due = await selectDueRows(clock(), userId);
  const counts = { enqueued: 0, raced: 0, skipped: 0, invalid: 0, failed: 0 };

  for (const row of due) {
    try {
      counts[await dispatchOne(row, clock, start)]++;
    } catch (err) {
      counts.failed++;
      logger.warn({ err }, `[workflows:tick] failed for workflow=${row.slug} (${row.id})`);
    }
  }

  if (due.length > 0) {
    logger.info(
      `[workflows:tick] scanned=${due.length} enqueued=${counts.enqueued} raced=${counts.raced} skipped=${counts.skipped} invalid=${counts.invalid} failed=${counts.failed}`,
    );
  }

  return { scanned: due.length, ...counts };
}

async function selectDueRows(now: Date, userId: string | undefined): Promise<DueRow[]> {
  // `workflows_next_run_at_idx` is a partial index for this WHERE.
  const rows = await db()
    .select({ id: workflows.id, slug: workflows.slug, nextRunAt: workflows.nextRunAt })
    .from(workflows)
    .leftJoin(workflowRevisions, eq(workflowRevisions.id, workflows.publishedRevisionId))
    .where(
      and(
        eq(workflows.status, "active"),
        isNull(workflows.blocked),
        sql`${workflows.trigger}->>'kind' = 'cron'`,
        sql`${workflows.nextRunAt} <= ${now.toISOString()}`,
        // `IS NOT TRUE` keeps a row with no revision, which `dispatchOne` reports.
        sql`(${workflows.isBuiltin} AND ${workflowRevisions.createdAt} > ${new Date(
          now.getTime() - NEW_REVISION_HOLD_MS,
        ).toISOString()}) IS NOT TRUE`,
        userId === undefined ? undefined : eq(workflows.userId, userId),
      ),
    )
    .orderBy(workflows.nextRunAt)
    .limit(BATCH);

  return rows.flatMap(({ nextRunAt, ...row }) => (nextRunAt ? [{ ...row, nextRunAt }] : []));
}

/**
 * Lock the due row and read it again. No row: another worker claimed the instant, or a settings
 * write moved it.
 */
async function lockDueRow(tx: DbTransaction, due: DueRow): Promise<WorkflowRow | undefined> {
  const [row] = await tx
    .select()
    .from(workflows)
    .where(
      and(
        eq(workflows.id, due.id),
        eq(workflows.nextRunAt, due.nextRunAt),
        eq(workflows.status, "active"),
        isNull(workflows.blocked),
      ),
    )
    .for("update");

  return row;
}

async function dispatchOne(
  due: DueRow,
  clock: () => Date,
  claimAndStart: typeof startRunInTx,
): Promise<DispatchOutcome> {
  let unclaimed: Exclude<DispatchOutcome, "enqueued"> = "raced";

  // Claim, run row, and enqueue are one operation.
  // `once` blocks a retried tick from adding a second job for the run of one instant.
  const claimed = await claimAndStart({
    claim: async (tx) => {
      const row = await lockDueRow(tx, due);

      if (!row) return null;

      const now = clock();

      const move = (set: Pick<WorkflowRow, "nextRunAt"> & { lastScheduledAt?: Date }) =>
        tx
          .update(workflows)
          .set({ ...set, rowVersion: sql`${workflows.rowVersion} + 1` })
          .where(eq(workflows.id, row.id));

      /** Null drops the row from the index until the user fixes the schedule. */
      const dropInvalid = async (reason: string) => {
        logger.warn(`[workflows:tick] ${reason} for workflow=${row.slug} (${row.id}); paused`);
        await move({ nextRunAt: null });
        unclaimed = "invalid";

        return null;
      };

      // A slug can belong to a user row, so `isBuiltin` decides if the module of the slug runs.
      const wf = row.isBuiltin ? getWorkflow(row.slug) : undefined;
      const userSettings = settings({ userId: row.userId, exec: tx });
      let storedTrigger = row.trigger;

      if (wf?.trigger.kind === "cron") {
        // The settings are the source, so an old row must not start a run that they do not allow.
        // If they cannot be read, this throws: the row stays due and only this row fails.
        const current = await syncLockedModuleRow({ row, wf, userSettings, exec: tx, now });

        if (current.nextRunAt?.getTime() !== due.nextRunAt.getTime()) {
          unclaimed = "skipped";

          return null;
        }

        storedTrigger = current.trigger;
      }

      const parsed = workflowTriggerSchema.safeParse(storedTrigger);

      if (!parsed.success) return dropInvalid(`invalid trigger (${parsed.error.message})`);

      const trigger = parsed.data;
      const revisionId = row.publishedRevisionId;

      // Activation and the seeder each set it, so a due row without one is a broken row. The row
      // stays due, so each tick counts it as failed until it is repaired.
      if (!revisionId) {
        throw new Error(
          `[workflows:tick] workflow=${row.slug} (${row.id}) has no published revision`,
        );
      }

      const timezone = await resolveWorkflowTimezone(row.userId, trigger, userSettings);

      // A module's run covers all the time since its last one, so a late row starts only its newest
      // instant. A user workflow with an old `next_run_at` replays each missed period, one per tick:
      // its next instant is from the old one, not from now. Activation re-primes from now.
      const nextRunAt = computeNextRunAt(trigger, { from: wf ? now : due.nextRunAt, timezone });

      if (!nextRunAt) return dropInvalid("cron-parser returned null");

      const scheduledFor =
        wf && trigger.kind === "cron"
          ? latestDueInstant(trigger, { after: due.nextRunAt, now, timezone })
          : due.nextRunAt;

      const scheduledForIso = scheduledFor.toISOString();

      await move({ nextRunAt, lastScheduledAt: scheduledFor });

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
        occurrence: {
          kind: "cron",
          workflowId: row.id,
          revisionId,
          scheduledFor: scheduledForIso,
        },
        trigger: { kind: "cron", scheduledFor: scheduledForIso },
      };
    },
    enqueue: "once",
  });

  return claimed ? "enqueued" : unclaimed;
}
