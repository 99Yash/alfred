import type { AgentRunTrigger } from "@alfred/db/schemas";
import { randomUUID } from "node:crypto";
import { publishedBuiltinRevisionId, startRun } from "@alfred/assistant/execution";
import { MEMORY_EXTRACTION_BRIEF } from "./memory-extraction";

/**
 * Create and enqueue a `memory-extraction` run for one user, outside its schedule. Used by the
 * `memory.extract.run` job, event triggers, and smoke scripts.
 */
export async function enqueueExtractionForUser(
  userId: string,
  opts?: {
    sinceDays?: number;
    maxDocs?: number;
    /** Skips the LLM call. */
    mode?: "auto" | "manual";
    manualProposals?: Record<
      string,
      Array<{ key: string; value: unknown; confidence: number; rationale: string }>
    >;
    /** Defaults to manual. `workflows.tick` starts the cron runs. */
    trigger?: Exclude<AgentRunTrigger, { kind: "cron" }>;
    /** Stable id from a retryable caller. */
    requestId?: string;
  },
): Promise<{ runId: string }> {
  const trigger = opts?.trigger ?? { kind: "manual" as const };

  // An event run names the seeded revision it was selected with (workflows.md §4).
  const occurrence =
    trigger.kind === "event"
      ? {
          trigger,
          workflowRevisionId: await publishedBuiltinRevisionId({
            userId,
            workflowSlug: "memory-extraction",
          }),
          occurrence: {
            kind: "event" as const,
            workflowId: "memory-extraction",
            provider: trigger.source ?? "unknown",
            eventId: trigger.eventId,
          },
        }
      : trigger.kind === "manual"
        ? {
            trigger,
            occurrence: {
              kind: "manual" as const,
              requestId: opts?.requestId ?? randomUUID(),
            },
          }
        : { trigger };

  const { runId } = await startRun({
    userId,
    workflowSlug: "memory-extraction",
    brief: MEMORY_EXTRACTION_BRIEF,
    input: {
      mode: opts?.mode ?? "auto",
      manualProposals: opts?.manualProposals,
      sinceDays: opts?.sinceDays,
      maxDocs: opts?.maxDocs,
    },
    ...occurrence,
  });

  return { runId };
}
