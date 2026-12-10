import { storedWorkflowRevisionToolsSchema } from "@alfred/contracts";
import { db } from "@alfred/db";
import {
  isBriefRevision,
  workflowRevisions,
  workflows,
  type AgentRun,
  type BriefRevisionArtifact,
  type Workflow as WorkflowRow,
  type WorkflowRevision,
} from "@alfred/db/schemas";
import { and, eq, sql } from "drizzle-orm";
import { getWorkflow, type AgentDbExecutor, type Workflow } from "./registry";
import { userAuthoredBriefWorkflow } from "./workflows/user-authored-brief";

type UserAuthoredWorkflowRow = Pick<WorkflowRow, "isBuiltin"> &
  Pick<
    WorkflowRevision,
    "allowedIntegrations" | "allowedTools" | "requiredCapabilities" | "approvedAt"
  > &
  Pick<BriefRevisionArtifact, "brief"> & {
    workflowId: string;
    revisionId: string;
  };

function builtinCannotPinRevision(workflowSlug: string): Error {
  return new Error(`[agent] builtin workflow slug=${workflowSlug} cannot pin a database revision`);
}

/**
 * The pinned revision decides which module runs (workflows.md §4). A brief revision runs the shared
 * brief workflow. A built-in revision names code, so it runs the registered module of its slug.
 * Each other mix fails loud:
 * - A brief revision on a registered slug. A later built-in took the slug of a user workflow, and
 *   the run must not run built-in code and ignore its brief.
 * - A built-in revision on a slug that this deploy does not register (a deleted built-in). The
 *   shared brief workflow has no such step and no such closure.
 * - No revision on a slug that this deploy does not register.
 * `createRun` checked the revision against the `workflows` row, and the revision FK keeps it while
 * the run exists. A run with a revision costs one read by primary key.
 */
export async function workflowForRun(
  run: Pick<AgentRun, "workflowSlug" | "workflowRevisionId">,
): Promise<Workflow<unknown>> {
  const registered = getWorkflow(run.workflowSlug);

  if (!run.workflowRevisionId) {
    if (registered) return registered;

    throw new Error(
      `[agent] no workflow registered for slug=${run.workflowSlug}; deploy mismatch?`,
    );
  }

  const [revision] = await db()
    .select({ brief: workflowRevisions.brief, codeVersion: workflowRevisions.codeVersion })
    .from(workflowRevisions)
    .where(eq(workflowRevisions.id, run.workflowRevisionId))
    .limit(1);

  if (!revision) {
    throw new Error(
      `[agent] run of slug=${run.workflowSlug} pins a missing revision=${run.workflowRevisionId}`,
    );
  }

  if (isBriefRevision(revision)) {
    if (registered) throw builtinCannotPinRevision(run.workflowSlug);

    return userAuthoredBriefWorkflow;
  }

  if (!registered) {
    throw new Error(
      `[agent] builtin workflow slug=${run.workflowSlug} is not registered in this deploy; deploy mismatch?`,
    );
  }

  return registered;
}

export interface ResolvedWorkflowForRun {
  workflow: Workflow<unknown>;
  workflowSlug: string;
  userAuthoredRow?: UserAuthoredWorkflowRow;
}

/**
 * A slug only in the `workflows` table is user-authored and runs the shared brief workflow.
 * A builtin slug missing from the registry is a deploy mismatch, so it throws.
 */
export async function resolveWorkflowForRun(args: {
  userId: string;
  workflowSlug: string;
  workflowRevisionId?: string | undefined;
  /** A delayed occurrence must not move to a newer published revision. */
  requireSelectedRevision?: boolean | undefined;
  tx?: AgentDbExecutor;
}): Promise<ResolvedWorkflowForRun> {
  const registered = getWorkflow(args.workflowSlug);

  if (registered) {
    if (args.workflowRevisionId) throw builtinCannotPinRevision(args.workflowSlug);

    return { workflow: registered, workflowSlug: registered.slug };
  }

  const ex = args.tx ?? db();

  const rows = await ex
    .select({
      workflowId: workflows.id,
      brief: workflowRevisions.brief,
      codeVersion: workflowRevisions.codeVersion,
      allowedIntegrations: workflowRevisions.allowedIntegrations,
      isBuiltin: workflows.isBuiltin,
      publishedRevisionId: workflows.publishedRevisionId,
      allowedTools: workflowRevisions.allowedTools,
      requiredCapabilities: workflowRevisions.requiredCapabilities,
      approvedAt: workflowRevisions.approvedAt,
    })
    .from(workflows)
    .leftJoin(
      workflowRevisions,
      and(
        eq(workflowRevisions.workflowId, workflows.id),
        eq(
          workflowRevisions.id,
          args.workflowRevisionId ??
            (args.requireSelectedRevision ? sql`NULL` : workflows.publishedRevisionId),
        ),
      ),
    )
    .where(and(eq(workflows.userId, args.userId), eq(workflows.slug, args.workflowSlug)))
    .limit(1);

  const row = rows[0];

  if (!row) {
    throw new Error(`[agent] no workflow registered or authored for slug=${args.workflowSlug}`);
  }

  if (row.isBuiltin) {
    throw new Error(
      `[agent] builtin workflow slug=${args.workflowSlug} exists in DB but is not registered in code`,
    );
  }

  const revisionId =
    args.workflowRevisionId ?? (args.requireSelectedRevision ? null : row.publishedRevisionId);

  if (
    !revisionId ||
    !isBriefRevision(row) ||
    row.allowedIntegrations === null ||
    !row.allowedTools ||
    !row.requiredCapabilities ||
    !row.approvedAt
  ) {
    throw new Error(
      `[agent] authored workflow slug=${args.workflowSlug} has no approved selected revision`,
    );
  }

  // A saved revision can list a removed tool. It drops here, so the run does not get it. If the
  // lists do not parse, they stay as read, and the workflow's metadata parse reports them.
  const tools = storedWorkflowRevisionToolsSchema.safeParse(row);
  const allowedTools = tools.success ? tools.data.allowedTools : row.allowedTools;

  const requiredCapabilities = tools.success
    ? tools.data.requiredCapabilities
    : row.requiredCapabilities;

  return {
    workflow: userAuthoredBriefWorkflow,
    workflowSlug: args.workflowSlug,
    userAuthoredRow: {
      brief: row.brief,
      allowedIntegrations: row.allowedIntegrations,
      isBuiltin: row.isBuiltin,
      workflowId: row.workflowId,
      revisionId,
      allowedTools,
      requiredCapabilities,
      approvedAt: row.approvedAt,
    },
  };
}
