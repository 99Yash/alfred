import { db, type DbTransaction } from "@alfred/db";
import { sha256Canonical } from "@alfred/db/hash";
import { agentRuns, user as userTable, workflowRevisions, workflows } from "@alfred/db/schemas";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  listPublicWorkflows,
  listResumeOnlyWorkflows,
  type Workflow,
} from "@alfred/assistant/execution";

export interface BuiltinWorkflowSeedPlan {
  seed: ReturnType<typeof listPublicWorkflows>;
  retireSlugs: string[];
}

export function getBuiltinWorkflowSeedPlan(): BuiltinWorkflowSeedPlan {
  return {
    seed: listPublicWorkflows(),
    retireSlugs: listResumeOnlyWorkflows().map((workflow) => workflow.slug),
  };
}

/** The fields the seeder copies from a registered module to its row. */
function seededFields(wf: Workflow<unknown>) {
  return {
    name: wf.name,
    description: wf.description ?? null,
    trigger: wf.trigger,
    allowedIntegrations: wf.allowedIntegrations ?? [],
  };
}

/**
 * Upsert one `workflows` row per builtin for a user, and point it at a revision for its code.
 * Refreshes the definition fields and never touches `status` or `next_run_at`, so a paused
 * builtin stays paused.
 * Cron builtins keep `next_run_at` null: their own ticks (`briefing.tick`,
 * `memory.extract.daily`) run them, and `workflows.tick` skips them.
 * Resume-only definitions are deleted, but only when the row is a builtin.
 */
export async function seedBuiltinWorkflowsForUser(userId: string): Promise<{
  seeded: number;
  retired: number;
  slugs: string[];
}> {
  const { seed: builtins, retireSlugs } = getBuiltinWorkflowSeedPlan();

  const rows = builtins.map((wf) => ({
    userId,
    slug: wf.slug,
    ...seededFields(wf),
    brief: null,
    steps: null,
    status: "active" as const,
    isBuiltin: true,
  }));

  const retired = await db().transaction(async (tx) => {
    const retiredRows =
      retireSlugs.length === 0 ? 0 : await retireBuiltinRows(tx, userId, retireSlugs);

    if (rows.length > 0) {
      await tx
        .insert(workflows)
        .values(rows)
        .onConflictDoUpdate({
          target: [workflows.userId, workflows.slug],
          set: {
            name: sql`excluded.name`,
            description: sql`excluded.description`,
            trigger: sql`excluded.trigger`,
            allowedIntegrations: sql`excluded.allowed_integrations`,
            // Bump `row_version` only on a real change, so Replicache gets it and a
            // no-op re-seed at every boot does not churn.
            rowVersion: sql`CASE WHEN (${workflows.name}, ${workflows.description}, ${workflows.trigger}, ${workflows.allowedIntegrations})
              IS DISTINCT FROM (excluded.name, excluded.description, excluded.trigger, excluded.allowed_integrations)
              THEN ${workflows.rowVersion} + 1 ELSE ${workflows.rowVersion} END`,
            // `status` and `next_run_at` are left out on purpose.
            updatedAt: sql`now()`,
          },
        });

      // The upsert locked each row for this transaction, so two boots cannot mint one number twice.
      for (const wf of builtins) await seedBuiltinRevision(tx, userId, wf);
    }

    return retiredRows;
  });

  return { seeded: rows.length, retired, slugs: rows.map((r) => r.slug) };
}

/**
 * A built-in revision is the registered module and its version (workflows.md §4). The hash also
 * covers the fields the seeder copies, so a changed trigger names a new definition. A boot with
 * no change adds no row. A new revision is active at seed, so both pointers move to it.
 */
async function seedBuiltinRevision(
  tx: DbTransaction,
  userId: string,
  wf: Workflow<unknown>,
): Promise<void> {
  const fields = seededFields(wf);

  const contentHash = sha256Canonical({
    slug: wf.slug,
    definitionVersion: wf.definitionVersion,
    ...fields,
    allowedIntegrations: fields.allowedIntegrations.toSorted(),
  });

  const [row] = await tx
    .select({
      id: workflows.id,
      currentHash: workflowRevisions.contentHash,
      currentNumber: workflowRevisions.revisionNumber,
    })
    .from(workflows)
    .leftJoin(
      workflowRevisions,
      and(
        eq(workflowRevisions.workflowId, workflows.id),
        eq(workflowRevisions.id, workflows.currentRevisionId),
      ),
    )
    .where(
      and(eq(workflows.userId, userId), eq(workflows.slug, wf.slug), eq(workflows.isBuiltin, true)),
    )
    .limit(1);

  // A user row that holds a built-in slug is not this seeder's to change.
  if (!row || row.currentHash === contentHash) return;

  const [revision] = await tx
    .insert(workflowRevisions)
    .values({
      workflowId: row.id,
      userId,
      revisionNumber: (row.currentNumber ?? 0) + 1,
      contentHash,
      ...fields,
      brief: null,
      codeVersion: wf.definitionVersion,
      approvedAt: new Date(),
    })
    .returning({ id: workflowRevisions.id });

  if (!revision) throw new Error(`[workflows:seed] no revision row for builtin=${wf.slug}`);

  await tx
    .update(workflows)
    .set({
      currentRevisionId: revision.id,
      publishedRevisionId: revision.id,
      rowVersion: sql`${workflows.rowVersion} + 1`,
    })
    .where(eq(workflows.id, row.id));
}

/**
 * Delete the rows of retired builtins. Their revisions go with them, so a run that named one keeps
 * its slug and loses the revision id: a retired definition has no row to show it.
 */
async function retireBuiltinRows(
  tx: DbTransaction,
  userId: string,
  retireSlugs: string[],
): Promise<number> {
  const retiring = and(
    eq(workflows.userId, userId),
    eq(workflows.isBuiltin, true),
    inArray(workflows.slug, retireSlugs),
  );

  const revisionIds = tx
    .select({ id: workflowRevisions.id })
    .from(workflowRevisions)
    .innerJoin(workflows, eq(workflows.id, workflowRevisions.workflowId))
    .where(retiring);

  await tx
    .update(agentRuns)
    .set({ workflowRevisionId: null })
    .where(and(eq(agentRuns.userId, userId), inArray(agentRuns.workflowRevisionId, revisionIds)));

  const deleted = await tx.delete(workflows).where(retiring).returning({ id: workflows.id });

  return deleted.length;
}

/**
 * Re-seed builtins for every user. Run at boot: otherwise a changed builtin trigger
 * never reaches existing users. That once stopped email triage in production.
 * Idempotent and cheap.
 */
export async function seedBuiltinWorkflowsForAllUsers(): Promise<{
  users: number;
  rowsTouched: number;
  rowsRetired: number;
}> {
  const users = await db().select({ id: userTable.id }).from(userTable);
  let rowsTouched = 0;
  let rowsRetired = 0;

  for (const u of users) {
    const result = await seedBuiltinWorkflowsForUser(u.id);
    rowsTouched += result.seeded;
    rowsRetired += result.retired;
  }

  return { users: users.length, rowsTouched, rowsRetired };
}
