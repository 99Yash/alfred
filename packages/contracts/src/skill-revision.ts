import { z } from "zod";

/**
 * The owner's decision on one skill body (ADR-0136 decision 1). A body from a model starts as
 * `pending`. `superseded` closes a proposal that has nothing left to decide.
 */
export const SKILL_REVISION_REVIEWS = ["pending", "accepted", "rejected", "superseded"] as const;

export const skillRevisionReviewSchema = z.enum(SKILL_REVISION_REVIEWS);

export type SkillRevisionReview = z.infer<typeof skillRevisionReviewSchema>;
