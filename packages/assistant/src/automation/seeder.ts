import { db, type DbTransaction } from "@alfred/db";
import { sha256Canonical } from "@alfred/db/hash";
import { user as userTable, workflowRevisions, workflows } from "@alfred/db/schemas";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  listResumeOnlyWorkflows,
  listSeededWorkflows,
  type Workflow,
} from "@alfred/assistant/execution";

export interface BuiltinWorkflowSeedPlan {
  seed: ReturnType<typeof listSeededWorkflows>;
  retireSlugs: string[];
}

export function getBuiltinWorkflowSeedPlan(): BuiltinWorkflowSeedPlan {
  return {
    seed: listSeededWorkflows(),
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
 * The content hash of a built-in revision (workflows.md §4). It covers the module slug, its
 * `definitionVersion`, its prompt constants, its shared tools, its step ids, and the fields that the seeder copies
 * (owner, 2026-12-11). `pnpm check:builtin-revisions` reads the same hash, so a changed prompt
 * with no new `definitionVersion` fails the check.
 */
export function builtinRevisionContentHash(wf: Workflow<unknown>): string {
  const fields = seededFields(wf);

  return sha256Canonical({
    slug: wf.slug,
    definitionVersion: wf.definitionVersion,
    ...fields,
    allowedIntegrations: fields.allowedIntegrations.toSorted(),
    prompts: wf.definitionPrompts ?? [],
    ...(wf.definitionTools ? { tools: wf.definitionTools.toSorted() } : {}),
    initialStep: wf.initialStep,
    stepIds: Object.keys(wf.steps).toSorted(),
  });
}

/**
 * Upsert one `workflows` row per seeded module for a user, and point it at a revision for its code.
 * Seeded modules are the public built-ins and the implicit ones (workflows.md §3).
 * Refreshes the definition fields and leaves `status` and `next_run_at` alone, so a paused
 * builtin stays paused. The one exception: an archived built-in whose module is seeded again
 * becomes active.
 * Cron builtins keep `next_run_at` null: their own ticks (`briefing.tick`,
 * `memory.extract.daily`) run them, and `workflows.tick` skips them.
 * Resume-only definitions are archived, but only when the row is a builtin.
 * A user row that holds a built-in slug is not this seeder's to change: the upsert and the
 * revision write skip it.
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
          setWhere: eq(workflows.isBuiltin, true),
          set: {
            name: sql`excluded.name`,
            description: sql`excluded.description`,
            trigger: sql`excluded.trigger`,
            allowedIntegrations: sql`excluded.allowed_integrations`,
            // A retired built-in whose module is seeded again comes back.
            status: sql`CASE WHEN ${workflows.status} = 'archived' THEN 'active' ELSE ${workflows.status} END`,
            // Bump `row_version` only on a real change, so Replicache gets it and a
            // no-op re-seed at every boot does not churn.
            rowVersion: sql`CASE WHEN (${workflows.name}, ${workflows.description}, ${workflows.trigger}, ${workflows.allowedIntegrations})
              IS DISTINCT FROM (excluded.name, excluded.description, excluded.trigger, excluded.allowed_integrations)
              OR ${workflows.status} = 'archived'
              THEN ${workflows.rowVersion} + 1 ELSE ${workflows.rowVersion} END`,
            // `next_run_at` is left out on purpose.
            updatedAt: sql`now()`,
          },
        });

      // The upsert locked each built-in row for this transaction, so two boots cannot mint one
      // number twice.
      await seedBuiltinRevisions(tx, userId, builtins);
    }

    return retiredRows;
  });

  return { seeded: rows.length, retired, slugs: rows.map((r) => r.slug) };
}

/**
 * A built-in revision is the registered module and its version (workflows.md §4). The hash is
 * {@link builtinRevisionContentHash}. A boot with no change adds no row. A new revision is active
 * at seed, so both pointers move to it.
 */
async function seedBuiltinRevisions(
  tx: DbTransaction,
  userId: string,
  builtins: Workflow<unknown>[],
): Promise<void> {
  const rows = await tx
    .select({
      id: workflows.id,
      slug: workflows.slug,
      currentHash: workflowRevisions.contentHash,
      // From the newest number, not the pointer, so a lagging pointer cannot break the unique index.
      lastNumber: sql<
        number | null
      >`(SELECT max(r.revision_number) FROM workflow_revisions r WHERE r.workflow_id = ${workflows.id})`,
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
      and(
        eq(workflows.userId, userId),
        eq(workflows.isBuiltin, true),
        inArray(
          workflows.slug,
          builtins.map((wf) => wf.slug),
        ),
      ),
    );

  const rowsBySlug = new Map(rows.map((row) => [row.slug, row]));

  for (const wf of builtins) {
    const row = rowsBySlug.get(wf.slug);
    const fields = seededFields(wf);
    const contentHash = builtinRevisionContentHash(wf);

    // No row: a user row holds the slug.
    if (!row || row.currentHash === contentHash) continue;

    const [revision] = await tx
      .insert(workflowRevisions)
      .values({
        workflowId: row.id,
        userId,
        revisionNumber: (row.lastNumber ?? 0) + 1,
        contentHash,
        ...fields,
        brief: null,
        codeVersion: wf.definitionVersion,
        ...(wf.definitionTools
          ? {
              allowedTools: [...wf.definitionTools],
              requiredCapabilities: wf.definitionTools.map((tool) => ({ tool })),
            }
          : {}),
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
}

/**
 * Archive the rows of retired builtins (owner, 2026-12-11). The row and its revisions stay, so each
 * run keeps the revision that it names, and the History still shows it. No cron or event starts
 * an archived row, because each trigger reads only `active` rows.
 */
async function retireBuiltinRows(
  tx: DbTransaction,
  userId: string,
  retireSlugs: string[],
): Promise<number> {
  const archived = await tx
    .update(workflows)
    .set({
      status: "archived",
      nextRunAt: null,
      rowVersion: sql`${workflows.rowVersion} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(workflows.userId, userId),
        eq(workflows.isBuiltin, true),
        inArray(workflows.slug, retireSlugs),
        sql`${workflows.status} <> 'archived'`,
      ),
    )
    .returning({ id: workflows.id });

  return archived.length;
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
