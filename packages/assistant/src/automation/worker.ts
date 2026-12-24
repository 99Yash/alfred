import { workflowsQueue } from "./queue";
import { PeriodicTask } from "@alfred/assistant/realtime/periodic-task";
import { syncAllModuleSchedules } from "./module-schedules";
import { dispatchDueCronWorkflows } from "./tick";

/**
 * Repairs a row that a settings write did not move. A timer and not a job kind of the queue, because
 * a server that is rolled back fails each job of a kind that it does not know.
 */
const scheduleRepair = new PeriodicTask({
  name: "workflow-schedule-repair",
  intervalMs: 60 * 60 * 1000,
  // The take-over has just synced each row.
  runOnStart: false,
  pass: syncAllModuleSchedules,
});

/**
 * The `workflows-tick` worker. The per-minute `workflows.tick` schedule is written at boot.
 */
export const workflowsWorker = workflowsQueue.consume({
  label: "workflows",
  // The handler is cheap; one at a time is right.
  concurrency: 1,
  handlers: {
    "workflows.tick": async () => dispatchDueCronWorkflows(),
  },
  alongside: [scheduleRepair],
  schedules: [
    {
      kind: "workflows.tick",
      repeat: { every: 60 * 1000 },
      opts: {
        attempts: 2,
        backoff: { type: "exponential", delay: 30_000 },
        removeOnComplete: { count: 120, age: 4 * 60 * 60 },
        removeOnFail: { count: 200, age: 24 * 60 * 60 },
      },
    },
  ],
});
