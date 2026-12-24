import { randomUUID } from "node:crypto";
import { BRIEFING_WORKFLOW_SLUGS, type BriefingSlot } from "@alfred/contracts";
import { startRun } from "@alfred/assistant/execution";
import { briefingRunRequest } from "./workflow-input";

/**
 * Create and enqueue a briefing run that the user asked for (`POST /api/me/briefings/run`).
 * `workflows.tick` starts the scheduled ones.
 */
export async function enqueueManualBriefingRun(args: {
  userId: string;
  slot: BriefingSlot;
  briefingDate: string;
}): Promise<{ runId: string }> {
  const { userId, slot, briefingDate } = args;

  const { runId } = await startRun({
    userId,
    workflowSlug: BRIEFING_WORKFLOW_SLUGS[slot],
    ...briefingRunRequest({ slot, briefingDate, reason: "manual" }),
    trigger: { kind: "manual" },
    occurrence: {
      kind: "manual",
      // One id per request. The occurrence index also holds terminal runs, so a fixed
      // `date:slot` id would hand every later retry the first failed run, and the worker
      // ignores a terminal run. The route's throttle and the `briefings` row status stop a
      // double click from making two live runs.
      requestId: `${briefingDate}:${slot}:manual:${randomUUID()}`,
    },
  });

  return { runId };
}
