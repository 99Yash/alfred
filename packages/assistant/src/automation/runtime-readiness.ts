import type { WorkflowRevisionDefinition } from "@alfred/contracts";
import { toMessage, workflowBlockedGeneration } from "@alfred/contracts";
import { db } from "@alfred/db";
import { agentRuns, isBriefRevision, workflowRevisions, workflows } from "@alfred/db/schemas";
import { and, eq } from "drizzle-orm";
import {
  scheduleWorkflowBlockedNotificationJob,
  workflowToolCatalog,
} from "@alfred/assistant/tool-runtime";
import { readWorkflowReadinessContext } from "./readiness-context";
import {
  resolveWorkflowReadiness,
  type WorkflowReadinessContext,
  type WorkflowReadinessProblem,
} from "./readiness";
import { reconcileWorkflowReadiness, withStoredRevisionTools } from "./revisions";

export type RuntimeReadinessResult =
  | { kind: "ready" }
  | { kind: "deferred"; reason: string }
  | { kind: "blocked"; problems: WorkflowReadinessProblem[]; newlyBlocked: boolean };

export function runtimeReadinessDisposition(
  problems: readonly WorkflowReadinessProblem[],
): "ready" | "deferred" | "blocked" {
  if (problems.length === 0) return "ready";

  // Only `trigger_degraded` left: time or an operator fixes it, so wait, do not block (#976).
  return problems.every((problem) => problem.code === "trigger_degraded") ? "deferred" : "blocked";
}

/** Recheck a run's pinned revision against current provider state. */
export async function checkWorkflowRunReadiness(args: {
  runId: string;
  userId: string;
}): Promise<RuntimeReadinessResult> {
  const [row] = await db()
    .select({ run: agentRuns, workflow: workflows, revision: workflowRevisions })
    .from(agentRuns)
    .leftJoin(
      workflowRevisions,
      and(
        eq(workflowRevisions.id, agentRuns.workflowRevisionId),
        eq(workflowRevisions.userId, agentRuns.userId),
      ),
    )
    .leftJoin(
      workflows,
      and(eq(workflows.userId, agentRuns.userId), eq(workflows.slug, agentRuns.workflowSlug)),
    )
    .where(and(eq(agentRuns.id, args.runId), eq(agentRuns.userId, args.userId)))
    .limit(1);

  if (!row) throw new Error(`[workflows:readiness] run not found: ${args.runId}`);

  // A sub-agent pins no revision. Only the user-authored brief workflow calls this check.
  if (!row.run.workflowRevisionId) return { kind: "ready" };

  // A built-in revision has no brief; no built-in workflow calls this check.
  const pinned = row.revision;

  if (!row.workflow || !pinned || !isBriefRevision(pinned)) {
    throw new Error(`[workflows:readiness] pinned revision is unavailable: ${args.runId}`);
  }

  let context: WorkflowReadinessContext;

  try {
    context = await readWorkflowReadinessContext(args.userId);
  } catch (error) {
    return { kind: "deferred", reason: toMessage(error) };
  }

  // A pinned revision can list a removed tool. It drops, so it does not block the run.
  const revision = withStoredRevisionTools(pinned);

  const definition: WorkflowRevisionDefinition = {
    name: revision.name,
    description: revision.description,
    brief: revision.brief,
    trigger: revision.trigger,
    allowedIntegrations: revision.allowedIntegrations,
    allowedTools: revision.allowedTools,
    requiredCapabilities: revision.requiredCapabilities,
  };

  const problems = resolveWorkflowReadiness({
    definition,
    context,
    toolCatalog: workflowToolCatalog(),
  });

  const disposition = runtimeReadinessDisposition(problems);

  if (disposition === "deferred") {
    return { kind: "deferred", reason: problems.map((problem) => problem.message).join(" ") };
  }

  // Locals keep the narrowing above; a callback does not keep a property narrowing.
  const workflowId = row.workflow.id;
  const revisionId = pinned.id;

  const recorded = await db().transaction(async (tx) => {
    const [lockedWorkflow] = await tx
      .select()
      .from(workflows)
      .where(and(eq(workflows.id, workflowId), eq(workflows.userId, args.userId)))
      .for("update");

    if (!lockedWorkflow) throw new Error(`[workflows:readiness] workflow disappeared`);

    if (lockedWorkflow.publishedRevisionId !== revisionId) {
      return { ownsWorkflow: false as const };
    }

    const before = lockedWorkflow.blocked;

    const reconciled = await reconcileWorkflowReadiness({
      userId: args.userId,
      workflow: lockedWorkflow,
      revisionId,
      readiness: problems,
      target: "activation",
      tx,
    });

    return { ownsWorkflow: true as const, before, reconciled };
  });

  if (!recorded.ownsWorkflow) {
    if (disposition === "ready") return { kind: "ready" };

    return { kind: "blocked", problems, newlyBlocked: false };
  }

  if (!recorded.reconciled.ok) {
    throw new Error(`[workflows:readiness] failed to record readiness verdict`);
  }

  if (disposition === "ready") return { kind: "ready" };
  const blocked = recorded.reconciled.workflow.blocked;
  const generation = blocked ? workflowBlockedGeneration(blocked) : null;

  const newlyBlocked =
    generation !== (recorded.before ? workflowBlockedGeneration(recorded.before) : null);

  // #561: one email per new blocker. The job id uses the blocker generation and the worker
  // checks `notifiedAt`, so it never sends twice. Scheduling never throws.
  if (newlyBlocked && generation) {
    await scheduleWorkflowBlockedNotificationJob({
      workflowId: row.workflow.id,
      userId: args.userId,
      generation,
    });
  }

  return { kind: "blocked", problems, newlyBlocked };
}
