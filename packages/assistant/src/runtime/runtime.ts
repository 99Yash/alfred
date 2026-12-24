import { setTimeout as sleep } from "node:timers/promises";
import {
  ensureDefaultActionPolicyForUser,
  startPolicyBustSubscriber,
  stopPolicyBustSubscriber,
} from "@alfred/assistant/action-policies";
import {
  seedBuiltinWorkflowsForAllUsers,
  seedBuiltinWorkflowsForUser,
  workflowsWorker,
} from "@alfred/assistant/automation";
import { ingestionWorker } from "@alfred/assistant/connections/ingestion";
import { deleteRetiredQueue, type BackgroundWorker } from "@alfred/assistant/queue-jobs";
import {
  startDocumentAskReconciler,
  stopDocumentAskReconciler,
} from "@alfred/assistant/connections";
import {
  startMcpConnectionRecovery,
  stopMcpConnectionRecovery,
} from "@alfred/assistant/connections/mcp";
import {
  chatMemoryWorker,
  conversationCompactionWorker,
  resultHandleSweepWorker,
} from "@alfred/assistant/chat";
import {
  agentWorker,
  approvalExpiryWorker,
  approvalNotificationWorker,
  priceSyncWorker,
  subAgentJoinWakeWorker,
  verifyMeteringModels,
} from "@alfred/assistant/execution";
import { memoryWorker } from "@alfred/assistant/knowledge";
import { scheduledJobsEnabled } from "@alfred/env/server";
import {
  closeEventBridge,
  closeReplicachePokeBridge,
  initEventBridge,
  initReplicachePokeBridge,
} from "@alfred/assistant/realtime";
import { reconcileInflightInvocations } from "@alfred/assistant/tool-runtime/mcp";
import { closeConnections, warmPool } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { registerRuntimeAdapters, unregisterRuntimeAdapters } from "./adapters/runtime-adapters";
import { logger } from "@alfred/logging";

/** Called once per newly created user, after the host installs the hook. */
export type RuntimeUserCreatedHandler = (user: { id: string }) => Promise<void>;

/** What the host owns and the assistant package must not import: transport, auth, the server (ADR-0089). */
export interface RuntimeConfig {
  /** Agent worker concurrency. The shared pool ceiling derives from it. */
  readonly workerConcurrency: number;
  /** Register built-in workflows, tools, and the tool-call-round adapter before any worker starts. */
  registerRecipes(): void;
  registerUserCreated(handler: RuntimeUserCreatedHandler): void;
  /** Fail the boot when persisted credentials are not fully sealed (#453). */
  assertCredentialsReady(): Promise<void>;
  /** Flush metering and traces. The host bounds the wait. */
  flushObservability(): Promise<void>;
}

/** The one lifecycle object a host process drives. */
export interface AssistantRuntime {
  /**
   * Start the workers. It changes no state that the previous server depends on, so a server that
   * fails here or in its health check leaves the previous one able to work.
   */
  start(): Promise<void>;
  /**
   * Take the scheduled work over from the previous server: seed the built-in rows, write the
   * schedules, and delete the retired queues. The host calls it one time, when it is healthy.
   */
  takeOver(): Promise<void>;
  stop(): Promise<void>;
}

/** Run one teardown step and return whether it finished. Never rethrows, so `stop` tries every step. */
export async function runShutdownStep(label: string, step: () => Promise<void>): Promise<boolean> {
  try {
    await step();

    return true;
  } catch (err) {
    logger.error({ err }, `Error during shutdown step ${label}`);

    return false;
  }
}

/** An in-process recovery loop. It has no queue and runs only when scheduled jobs are enabled. */
interface ScheduledLoop {
  readonly kind: "scheduled-loop";
  /** The shutdown log label. */
  readonly label: string;
  readonly start: () => void;
  readonly stop: () => Promise<void>;
}

type BackgroundService = BackgroundWorker | ScheduledLoop;

/**
 * Teardown order. Each group stops every member, then closes every member's
 * queue, so a worker that enqueues onto a sibling's queue shares its group:
 * the chat-memory worker enqueues agent runs, so it stops before the agent
 * queue closes. The scheduled loops stop first; no step waits on them.
 * The names here and the keys of `backgroundServices` must match exactly.
 */
const SHUTDOWN_ORDER = [
  ["documentAskReconciler", "mcpConnectionRecovery"],
  ["agent", "subAgentJoinWake", "chatMemory", "conversationCompaction"],
  ["approvalNotification"],
  ["approvalExpiry"],
  ["ingestion"],
  ["memory"],
  ["priceSync", "resultHandleSweep"],
  ["workflows"],
] as const;

type BackgroundServiceName = (typeof SHUTDOWN_ORDER)[number][number];

/**
 * Every background module, in boot order. Workers start in this order. At the
 * take-over (with scheduled jobs on) the loops start and the repeatables register
 * in this order. `satisfies` rejects a key that `SHUTDOWN_ORDER` does not name
 * and a name that has no record, so no module can start without a teardown.
 */
function backgroundServices(config: RuntimeConfig) {
  return {
    // The pool ceiling derives from this same value (#437), so throughput cannot outrun the pool.
    agent: agentWorker({ concurrency: config.workerConcurrency }),
    subAgentJoinWake: subAgentJoinWakeWorker,
    ingestion: ingestionWorker,
    memory: memoryWorker,
    chatMemory: chatMemoryWorker,
    conversationCompaction: conversationCompactionWorker,
    // Daily models.dev price sync. Ungated: it runs in dev too.
    priceSync: priceSyncWorker,
    // Daily sweep of expired result handles (ADR-0087). Ungated: it runs in dev too.
    resultHandleSweep: resultHandleSweepWorker,
    workflows: workflowsWorker,
    approvalNotification: approvalNotificationWorker,
    approvalExpiry: approvalExpiryWorker,
    mcpConnectionRecovery: {
      kind: "scheduled-loop",
      label: "MCP connection recovery",
      start: startMcpConnectionRecovery,
      stop: stopMcpConnectionRecovery,
    },
    // Re-runs document-ask threads that a lost media job left. Gated: dev needs
    // no recovery, and an ungated pass would resolve rows under DB tests.
    documentAskReconciler: {
      kind: "scheduled-loop",
      label: "document-ask reconciler",
      start: startDocumentAskReconciler,
      stop: stopDocumentAskReconciler,
    },
  } satisfies Record<BackgroundServiceName, BackgroundService>;
}

/**
 * Queues that no module declares any more. BullMQ keeps a schedule in Redis after its code is gone.
 * `briefing-cron` held the hourly `briefing.tick` until 2026-12-22.
 */
const RETIRED_QUEUES = ["briefing-cron"] as const;

/** The BullMQ connection has no bound of its own, so a silent Redis would hold the caller forever. */
const RETIRED_QUEUE_DEADLINE_MS = 10_000;

/**
 * No worker reads a retired queue, so a failure or a hang here must not fail the take-over. The next
 * boot tries again.
 */
async function deleteRetiredQueues(): Promise<void> {
  for (const name of RETIRED_QUEUES) {
    const deletion = deleteRetiredQueue(name).then(
      () => "done" as const,
      (err: unknown) => {
        logger.error({ err }, `[runtime] could not delete the retired queue ${name}`);

        return "failed" as const;
      },
    );

    const outcome = await Promise.race([
      deletion,
      sleep(RETIRED_QUEUE_DEADLINE_MS, "timed-out" as const, { ref: false }),
    ]);

    if (outcome === "timed-out") {
      logger.warn(`[runtime] the delete of the retired queue ${name} did not end in time`);
    }
  }
}

/**
 * Delete every persisted repeatable job scheduler and return the count.
 * BullMQ keeps schedulers in Redis across restarts, so skipping
 * `schedule` alone still fires a prior run's crons.
 * Reads the live set, so a scheduler added later is covered too.
 */
async function clearPersistedJobSchedulers(services: readonly BackgroundWorker[]): Promise<number> {
  let removed = 0;

  for (const service of services) {
    // A dev convenience must never fail boot.
    try {
      removed += (await service.repeatable?.clear()) ?? 0;
    } catch (err) {
      logger.error({ err }, `[runtime] could not clear schedulers for ${service.label}`);
    }
  }

  return removed;
}

/** The runtime owns registration order, worker start order, and teardown order. */
export function createAssistantRuntime(config: RuntimeConfig): AssistantRuntime {
  const services: Record<BackgroundServiceName, BackgroundService> = backgroundServices(config);
  const bootOrder = Object.values(services);

  return {
    async start(): Promise<void> {
      await warmPool();
      // #453: a half-converted credential table must fail the boot, not degrade.
      // See `docs/runbooks/oauth-credential-vault-rollout.md`.
      await config.assertCredentialsReady();
      // ADR-0035: without `model_prices.context_window` the compactor cannot size
      // its threshold, and the boss loops unbounded.
      await verifyMeteringModels();

      // ADR-0018: settle MCP invocations a prior process left in flight, before
      // any worker can pick up an MCP call. Ambiguous writes stay blocked.
      await reconcileInflightInvocations();

      await initEventBridge();
      await initReplicachePokeBridge();

      // Built-ins first: a leased job may name one of them.
      config.registerRecipes();
      // System-tool ports, after the built-ins and before any dispatch.
      registerRuntimeAdapters();

      config.registerUserCreated(async (user) => {
        await seedBuiltinWorkflowsForUser(user.id);
        await ensureDefaultActionPolicyForUser(user.id);
      });

      await startPolicyBustSubscriber();

      for (const service of bootOrder) {
        if (service.kind === "worker") await service.start();
      }
    },

    async takeOver(): Promise<void> {
      await seedBuiltinWorkflowsForAllUsers();

      // Crons spend money and send mail with nobody watching, so they are off
      // outside production unless enabled. `pnpm dev` runs under `tsx watch`,
      // which can outlive its terminal: one orphan once ran for three days.
      // Workers still run: they only act on jobs someone enqueued. An ungated
      // worker's crons (the price sync) cost nothing, so they always register.
      if (scheduledJobsEnabled()) {
        for (const service of bootOrder) {
          if (service.kind === "scheduled-loop") service.start();
        }

        for (const service of bootOrder) {
          if (service.kind === "worker" && service.repeatable) await service.repeatable.schedule();
        }
      } else {
        const workers = bootOrder.flatMap((service) =>
          service.kind === "worker" ? [service] : [],
        );

        const removed = await clearPersistedJobSchedulers(
          workers.filter((service) => !service.repeatable?.ungated),
        );

        for (const service of workers) {
          if (service.repeatable?.ungated) await service.repeatable.schedule();
        }

        logger.info(
          `[runtime] scheduled jobs are OFF — workers still run, but only ungated crons will fire${
            removed > 0 ? `; removed ${removed} scheduler(s) a previous run left in Redis` : ""
          }. Set ALFRED_RUN_SCHEDULED_JOBS=true to enable them.`,
        );
      }

      // Last: the rows and the schedule that replace the old schedule are in place before it goes.
      await deleteRetiredQueues();
    },

    async stop(): Promise<void> {
      // Keep the order, but attempt every step.
      const stopped = new Set<BackgroundServiceName>();

      for (const group of SHUTDOWN_ORDER) {
        for (const name of group) {
          const service = services[name];
          const label = service.kind === "worker" ? `${service.label} worker` : service.label;

          if (await runShutdownStep(label, service.stop)) stopped.add(name);
        }

        for (const name of group) {
          const service = services[name];

          if (service.kind === "worker") {
            await runShutdownStep(`${service.label} queue`, service.close);
          }
        }
      }

      logger.info("Worker shutdown attempted");

      const agentWorkerStopped = stopped.has("agent");
      const ingestionWorkerStopped = stopped.has("ingestion");

      // A worker that failed to stop keeps its adapters, so a leased job still finds them.
      if (!agentWorkerStopped) {
        logger.warn("System-tool adapters retained because the agent worker did not stop");
      }

      if (!ingestionWorkerStopped) {
        logger.warn("Ingestion adapters retained because the ingestion worker did not stop");
      }

      unregisterRuntimeAdapters({ agentWorkerStopped, ingestionWorkerStopped });

      try {
        // Flush before the pool and Redis close: metering writes need the pool,
        // and Langfuse batches spans, so a redeploy would drop a short turn's trace.
        await config.flushObservability();
        logger.info("Observability flushed");
      } catch (err) {
        logger.error({ err }, "Error flushing observability");
      }

      try {
        await stopPolicyBustSubscriber();
        await closeEventBridge();
        await closeReplicachePokeBridge();
        await closeRedis();
        logger.info("Redis closed");
      } catch (err) {
        logger.error({ err }, "Error closing Redis");
      }

      try {
        await closeConnections();
        logger.info("DB pool closed");
      } catch (err) {
        logger.error({ err }, "Error closing DB");
      }
    },
  };
}
