import { assertNever, type SkillRevisionReview } from "@alfred/contracts";
import { db } from "@alfred/db";
import { skillRevisions, skills } from "@alfred/db/schemas";
import { logger } from "@alfred/logging";
import { and, eq, sql } from "drizzle-orm";
import { publishedBuiltinRevisionId, startRun } from "@alfred/assistant/execution";
import { emitReplicachePokes } from "@alfred/assistant/triggers";
import { SKILL_DOCUMENTATION_WORKFLOW_SLUG } from "./skill-documentation-workflow-input";

/**
 * The owner's decision on a proposed skill body (ADR-0136 decision 1). This is the only writer of
 * `skills.current_revision_id`. It takes a revision id and never a body, so a run cannot pass it
 * text. The HTTP route of the signed-in owner is the only caller.
 */
export interface DecideRevisionArgs {
  userId: string;
  skillId: string;
  revisionId: string;
  decision: "accept" | "reject";
}

export type DecideRevisionOutcome =
  | { kind: "decided"; review: "accepted" | "rejected" }
  /** Another body went live after this proposal. An accept would drop that body unseen. */
  | { kind: "stale" }
  /** A repeated click, or a newer proposal replaced this one. */
  | { kind: "not_pending"; review: SkillRevisionReview }
  /** No such revision on a skill that the user owns. */
  | { kind: "not_found" };

export async function decideSkillRevision(
  args: DecideRevisionArgs,
): Promise<DecideRevisionOutcome> {
  const { outcome, learnRunId } = await db().transaction(async (tx) => {
    const decided = (value: DecideRevisionOutcome, runId: string | null = null) => ({
      outcome: value,
      learnRunId: runId,
    });

    // The same lock as `proposeSkillRevision`, so the live revision cannot move under the check.
    const [skill] = await tx
      .select({ currentRevisionId: skills.currentRevisionId })
      .from(skills)
      .where(and(eq(skills.id, args.skillId), eq(skills.userId, args.userId)))
      .limit(1)
      .for("update");

    if (!skill) return decided({ kind: "not_found" });

    const [revision] = await tx
      .select({
        id: skillRevisions.id,
        kind: skillRevisions.kind,
        review: skillRevisions.review,
        baseRevisionId: skillRevisions.baseRevisionId,
        proposedName: skillRevisions.proposedName,
        createdByRunId: skillRevisions.createdByRunId,
      })
      .from(skillRevisions)
      .where(and(eq(skillRevisions.id, args.revisionId), eq(skillRevisions.skillId, args.skillId)))
      .limit(1);

    if (!revision) return decided({ kind: "not_found" });

    if (revision.review !== "pending") {
      return decided({ kind: "not_pending", review: revision.review });
    }

    const review = args.decision === "accept" ? "accepted" : "rejected";

    if (review === "accepted" && revision.baseRevisionId !== skill.currentRevisionId) {
      return decided({ kind: "stale" });
    }

    await tx
      .update(skillRevisions)
      .set({
        review,
        decidedAt: new Date(),
        rowVersion: sql`${skillRevisions.rowVersion} + 1`,
      })
      .where(eq(skillRevisions.id, revision.id));

    if (review === "rejected") return decided({ kind: "decided", review });

    await tx
      .update(skills)
      .set({
        currentRevisionId: revision.id,
        status: "active",
        rowVersion: sql`${skills.rowVersion} + 1`,
        ...(revision.proposedName ? { name: revision.proposedName } : {}),
      })
      .where(eq(skills.id, args.skillId));

    return decided(
      { kind: "decided", review },
      revision.kind === "distilled" ? revision.createdByRunId : null,
    );
  });

  switch (outcome.kind) {
    case "decided":
      emitReplicachePokes([args.userId], args.skillId);

      if (learnRunId !== null) await startDocumentation({ ...args, learnRunId });

      return outcome;
    case "stale":
    case "not_pending":
    case "not_found":
      return outcome;
    default:
      return assertNever(outcome, "skill revision decision");
  }
}

/**
 * Phase 2 of Learn starts after the accept, because it extends only a body that the owner
 * accepted. A failed start does not undo the accept: the skill works without the extra detail.
 */
async function startDocumentation(args: {
  userId: string;
  skillId: string;
  learnRunId: string;
}): Promise<void> {
  // The event id is the Learn run id, so History can find each documentation run.
  const eventId = `learn-skill:${args.learnRunId}`;

  try {
    await startRun({
      userId: args.userId,
      workflowSlug: SKILL_DOCUMENTATION_WORKFLOW_SLUG,
      input: { skillId: args.skillId, triggeringLearnRunId: args.learnRunId },
      metadata: { triggeringLearnRunId: args.learnRunId },
      trigger: { kind: "event", source: "learn-skill", type: "completed", eventId },
      workflowRevisionId: await publishedBuiltinRevisionId({
        userId: args.userId,
        workflowSlug: SKILL_DOCUMENTATION_WORKFLOW_SLUG,
      }),
      occurrence: {
        kind: "event",
        workflowId: SKILL_DOCUMENTATION_WORKFLOW_SLUG,
        provider: "learn-skill",
        eventId,
      },
    });
  } catch (err) {
    // Also the unique violation of a live documentation run of this skill. That run has an older
    // base, so `proposeSkillRevision` closes its body, and this body stays without documentation.
    logger.warn({ err, skillId: args.skillId }, "skill documentation did not start");
  }
}
