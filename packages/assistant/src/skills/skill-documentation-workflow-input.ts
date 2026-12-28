import { z } from "zod";

/**
 * Input and slug for `skill-documentation`, phase 2 of Learn (ADR-0017).
 * It starts when the owner accepts a `learn-skill` body. One live run per skill: the concurrency
 * index blocks a start while one runs.
 */

export const SKILL_DOCUMENTATION_WORKFLOW_SLUG = "skill-documentation";

export const skillDocumentationInputSchema = z.object({
  skillId: z.string().min(1),
  /** Telemetry only. The workflow re-reads `skills.current_revision_id`. */
  triggeringLearnRunId: z.string().optional(),
});

export type SkillDocumentationInput = z.infer<typeof skillDocumentationInputSchema>;

/** At most one live documentation run per skill. A completed run frees it. */
export function skillDocumentationConcurrencyKey(skillId: string): string {
  return `skill-doc:${skillId}`;
}
