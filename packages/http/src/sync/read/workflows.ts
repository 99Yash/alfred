import { isUserVisibleWorkflow } from "@alfred/assistant/execution";
import {
  workflowRevisions,
  workflows,
  type Workflow,
  type WorkflowRevision,
} from "@alfred/db/schemas";
import { SYNC_MODEL } from "@alfred/sync";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { syncEntity } from "./sync-entity";

type WorkflowRow = { workflow: Workflow; currentRevision: WorkflowRevision | null };

const ownedByUser = (userId: string) => eq(workflows.userId, userId);

/** The seeder archives a retired built-in and keeps its runs (owner, 2026-12-11). No card shows it. */
const notRetiredBuiltin = sql`NOT (${workflows.isBuiltin} AND ${workflows.status} = 'archived')`;

// Built-ins sync too, read-only. Keyed by `slug`, the editor's route param.
// The current-revision join runs only in the load stage.
export const fetchWorkflows = syncEntity(SYNC_MODEL.workflow, {
  versionQuery: async (tx, userId) => {
    const rows = await tx
      .select({
        slug: workflows.slug,
        rowVersion: workflows.rowVersion,
        isBuiltin: workflows.isBuiltin,
      })
      .from(workflows)
      .where(and(ownedByUser(userId), notRetiredBuiltin))
      .orderBy(asc(workflows.slug));

    return rows.filter(isUserVisibleWorkflow);
  },
  loadQuery: async (tx, userId, changed) => {
    const rows: WorkflowRow[] = await tx
      .select({ workflow: workflows, currentRevision: workflowRevisions })
      .from(workflows)
      .leftJoin(workflowRevisions, eq(workflows.currentRevisionId, workflowRevisions.id))
      .where(
        and(
          ownedByUser(userId),
          inArray(
            workflows.slug,
            changed.map((v) => v.slug),
          ),
        ),
      )
      .orderBy(asc(workflows.slug));

    return rows;
  },
  map: ({ workflow: w, currentRevision }: WorkflowRow) => ({
    id: w.id,
    userId: w.userId,
    slug: w.slug,
    // Show the current draft, not the published row, or a save looks reverted after a pull.
    name: currentRevision?.name ?? w.name,
    description: currentRevision?.description ?? w.description,
    // A built-in row holds the user's own hour; its revision holds the default.
    trigger: w.isBuiltin ? w.trigger : (currentRevision?.trigger ?? w.trigger),
    brief: currentRevision?.brief ?? w.brief,
    allowedIntegrations: currentRevision?.allowedIntegrations ?? w.allowedIntegrations,
    currentRevisionId: w.currentRevisionId,
    publishedRevisionId: w.publishedRevisionId,
    blocked: w.blocked,
    status: w.status,
    isBuiltin: w.isBuiltin,
    lastRunAt: w.lastRunAt,
    lastRunStatus: w.lastRunStatus,
    nextRunAt: w.nextRunAt,
    rowVersion: w.rowVersion,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  }),
});
