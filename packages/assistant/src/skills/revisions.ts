import type { JsonObject, SkillRevisionReview } from "@alfred/contracts";
import { db, type DbTransaction } from "@alfred/db";
import { skillRevisions, skillRuns, skills } from "@alfred/db/schemas";
import { and, eq, notInArray, or, sql } from "drizzle-orm";
import { emitReplicachePokes } from "@alfred/assistant/triggers";

/**
 * Store one skill body from a model as a proposal (ADR-0136 decision 1). This module never writes
 * `skills.current_revision_id`: only the owner's accept in `./review` does. `distilled` comes from
 * `learn-skill`, and `documented` from `skill-documentation`.
 */
export type ProposeRevisionArgs = {
  userId: string;
  skillId: string;
  body: string;
  metadata?: JsonObject;
  createdByRunId: string;
} & (
  | {
      kind: "distilled";
      /** An accept also overwrites `skills.name`. */
      proposedName: string;
    }
  | {
      kind: "documented";
      /** The live revision that the run read and extended. */
      baseRevisionId: string;
    }
);

export interface ProposeRevisionResult {
  revisionId: string;
  /** `superseded` when the owner has nothing to decide. A retry reads the stored value. */
  review: SkillRevisionReview;
}

export async function proposeSkillRevision(
  args: ProposeRevisionArgs,
): Promise<ProposeRevisionResult> {
  const result = await db().transaction(async (tx) => {
    // The lock orders two proposals, and a proposal against an accept.
    const [skill] = await tx
      .select({ currentRevisionId: skills.currentRevisionId })
      .from(skills)
      .where(and(eq(skills.id, args.skillId), eq(skills.userId, args.userId)))
      .limit(1)
      .for("update");

    if (!skill) {
      throw new Error(`[skill-revisions] skill not found or not owned by user: ${args.skillId}`);
    }

    // Idempotent on (skillId, createdByRunId). The lock makes this read safe, and
    // `skill_revisions_run_idx` backs it.
    const [existing] = await tx
      .select({ id: skillRevisions.id, review: skillRevisions.review })
      .from(skillRevisions)
      .where(
        and(
          eq(skillRevisions.skillId, args.skillId),
          eq(skillRevisions.createdByRunId, args.createdByRunId),
        ),
      )
      .limit(1);

    if (existing) return { revisionId: existing.id, review: existing.review, created: false };

    const review = await reviewOfNewProposal(tx, args, skill.currentRevisionId);

    if (review === "pending") {
      await tx
        .update(skillRevisions)
        .set({
          review: "superseded",
          decidedAt: new Date(),
          rowVersion: sql`${skillRevisions.rowVersion} + 1`,
        })
        .where(and(eq(skillRevisions.skillId, args.skillId), eq(skillRevisions.review, "pending")));
    }

    const [revision] = await tx
      .insert(skillRevisions)
      .values({
        skillId: args.skillId,
        userId: args.userId,
        kind: args.kind,
        body: args.body,
        review,
        baseRevisionId: args.kind === "documented" ? args.baseRevisionId : skill.currentRevisionId,
        proposedName: args.kind === "distilled" ? args.proposedName : null,
        decidedAt: review === "pending" ? null : new Date(),
        metadata: args.metadata ?? {},
        createdByRunId: args.createdByRunId,
      })
      .returning({ id: skillRevisions.id });

    if (!revision) throw new Error("[skill-revisions] revision insert returned no row");

    return { revisionId: revision.id, review, created: true };
  });

  // No poke on a retry that found the existing revision.
  if (result.created) emitReplicachePokes([args.userId], args.skillId);

  return { revisionId: result.revisionId, review: result.review };
}

/** The body without empty lines and line-end spaces, which are not a change to ask the owner about. */
const visibleLines = (body: string) =>
  body
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "")
    .join("\n");

/**
 * A distilled body answers the owner's own Learn click, so it always goes to the owner.
 * A documented body is background work. It does not go to the owner when the live body moved after
 * the run read it, when it changes nothing, or when a newer Learn body waits for a decision.
 */
async function reviewOfNewProposal(
  tx: DbTransaction,
  args: ProposeRevisionArgs,
  currentRevisionId: string | null,
): Promise<"pending" | "superseded"> {
  if (args.kind === "distilled") return "pending";

  if (args.baseRevisionId !== currentRevisionId) return "superseded";

  const rows = await tx
    .select({
      id: skillRevisions.id,
      kind: skillRevisions.kind,
      review: skillRevisions.review,
      body: skillRevisions.body,
    })
    .from(skillRevisions)
    .where(
      and(
        eq(skillRevisions.skillId, args.skillId),
        or(eq(skillRevisions.id, currentRevisionId), eq(skillRevisions.review, "pending")),
      ),
    );

  const nothingToDecide = rows.some((row) =>
    row.id === currentRevisionId
      ? visibleLines(row.body) === visibleLines(args.body)
      : row.kind === "distilled",
  );

  return nothingToDecide ? "superseded" : "pending";
}

/** `kind` is `learn` for `learn-skill` and `document` for `skill-documentation`. */
export interface RecordSkillRunArgs {
  userId: string;
  skillId: string;
  kind: "learn" | "document";
  agentRunId: string;
}

export async function recordSkillRun(args: RecordSkillRunArgs): Promise<{ id: string }> {
  // Atomic upsert on agent_run_id, so concurrent callers cannot both insert.
  const inserted = await db()
    .insert(skillRuns)
    .values({
      skillId: args.skillId,
      userId: args.userId,
      kind: args.kind,
      agentRunId: args.agentRunId,
      status: "running",
    })
    .onConflictDoNothing({ target: skillRuns.agentRunId })
    .returning({ id: skillRuns.id });

  if (inserted[0]) {
    emitReplicachePokes([args.userId], args.skillId);

    return inserted[0];
  }

  const [existing] = await db()
    .select({ id: skillRuns.id })
    .from(skillRuns)
    .where(eq(skillRuns.agentRunId, args.agentRunId))
    .limit(1);

  if (!existing) {
    throw new Error(`[skill-revisions] skill_runs upsert conflicted but no row found on lookup`);
  }

  return existing;
}

/** Idempotent: a second call is a no-op. */
export interface FinalizeSkillRunArgs {
  agentRunId: string;
  status: "completed" | "failed" | "cancelled";
  producedRevisionId?: string;
}

export async function finalizeSkillRun(args: FinalizeSkillRunArgs): Promise<void> {
  const updated = await db()
    .update(skillRuns)
    .set({
      status: args.status,
      producedRevisionId: args.producedRevisionId ?? null,
      endedAt: new Date(),
      rowVersion: sql`${skillRuns.rowVersion} + 1`,
    })
    .where(
      and(
        eq(skillRuns.agentRunId, args.agentRunId),
        notInArray(skillRuns.status, ["completed", "failed", "cancelled"]),
      ),
    )
    .returning({ userId: skillRuns.userId, skillId: skillRuns.skillId });

  const run = updated[0];

  if (run) emitReplicachePokes([run.userId], run.skillId);
}
