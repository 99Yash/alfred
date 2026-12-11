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
import { getWorkflow, isSeededWorkflow, type AgentDbExecutor, type Workflow } from "./registry";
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
  return new Error(`[agent] builtin workflow slug=${workflowSlug} cannot pin a brief revision`);
}

function rowlessCannotPinRevision(workflowSlug: string): Error {
  return new Error(`[agent] workflow slug=${workflowSlug} has no row, so it cannot pin a revision`);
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
  /**
   * The revision the run names (workflows.md §4). Null for a module that no row holds: an internal
   * slug that is not implicit (a chat turn, a sub-agent) or a resume-only module.
   */
  revisionId: string | null;
  userAuthoredRow?: UserAuthoredWorkflowRow;
}

/**
 * A seeded built-in names the revision that the seeder wrote, and a user workflow names the one
 * that the owner approved. A slug only in the `workflows` table is user-authored and runs the
 * shared brief workflow. A builtin slug missing from the registry is a deploy mismatch, so it
 * throws.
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

  if (registered && !isSeededWorkflow(registered)) {
    if (args.workflowRevisionId) throw rowlessCannotPinRevision(args.workflowSlug);

    return { workflow: registered, workflowSlug: registered.slug, revisionId: null };
  }

  const ex = args.tx ?? db();

  const rows = await ex
    .select({
      workflowId: workflows.id,
      revisionId: workflowRevisions.id,
      brief: workflowRevisions.brief,
      codeVersion: workflowRevisions.codeVersion,
      allowedIntegrations: workflowRevisions.allowedIntegrations,
      isBuiltin: workflows.isBuiltin,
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

  if (registered) {
    // The seeder writes the row and its revision at boot and at sign-up.
    if (!row?.isBuiltin || !row.revisionId) {
      throw new Error(
        `[agent] builtin workflow slug=${args.workflowSlug} has no seeded row with the selected revision`,
      );
    }

    return { workflow: registered, workflowSlug: registered.slug, revisionId: row.revisionId };
  }

  if (!row) {
    throw new Error(`[agent] no workflow registered or authored for slug=${args.workflowSlug}`);
  }

  if (row.isBuiltin) {
    throw new Error(
      `[agent] builtin workflow slug=${args.workflowSlug} exists in DB but is not registered in code`,
    );
  }

  const { revisionId } = row;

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
    revisionId,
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

/**
 * The published revision of a user's seeded builtin. A module that owns its own tick or event
 * selects it with the occurrence, as `workflows.tick` reads it from the row.
 * Temporary: workflows.md §4 moves each module tick behind the trigger table. Then the trigger row
 * supplies the revision, and this function goes away.
 */
export async function publishedBuiltinRevisionId(args: {
  userId: string;
  workflowSlug: string;
  tx?: AgentDbExecutor;
}): Promise<string> {
  const [row] = await (args.tx ?? db())
    .select({ revisionId: workflows.publishedRevisionId })
    .from(workflows)
    .where(
      and(
        eq(workflows.userId, args.userId),
        eq(workflows.slug, args.workflowSlug),
        eq(workflows.isBuiltin, true),
      ),
    )
    .limit(1);

  if (!row?.revisionId) {
    throw new Error(
      `[agent] builtin workflow slug=${args.workflowSlug} has no seeded revision for this user`,
    );
  }

  return row.revisionId;
}
