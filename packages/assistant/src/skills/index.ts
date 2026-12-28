/** Skills: Learn phase 1, revision persistence, and documentation phase 2 (ADR-0017). */

// Phase 1
export {
  LEARN_SKILL_WORKFLOW_SLUG,
  learnSkillConcurrencyKey,
  learnSkillWorkflowInputSchema,
} from "./workflow-input";

export { MENTION_KINDS, parseMentions, parsedMentionSchema, resolveMentions } from "./mentions";

export type { MentionKind, MentionRegistry, ParsedMention } from "./mentions";

export { collectSkillLearnContext } from "./context";

export type { SkillLearnContext } from "./context";

export { distillResultSchema, distillSkill } from "./distill";

export type { DistillResult, DistillSkillArgs, DistillSkillResult } from "./distill";

export { learnSkillWorkflow } from "./learn-skill";

// Authoring: the user's create and regenerate actions
export { createSkill, relearnSkill } from "./authoring";

export type {
  CreateSkillArgs,
  CreatedSkill,
  RelearnSkillArgs,
  RelearnSkillOutcome,
} from "./authoring";

// The owner's decision on a proposed body
export { decideSkillRevision } from "./review";

export type { DecideRevisionArgs, DecideRevisionOutcome } from "./review";

// Revisions (shared)
export { proposeSkillRevision, finalizeSkillRun, recordSkillRun } from "./revisions";

export type {
  FinalizeSkillRunArgs,
  ProposeRevisionArgs,
  ProposeRevisionResult,
  RecordSkillRunArgs,
} from "./revisions";

// Phase 2
export {
  SKILL_DOCUMENTATION_WORKFLOW_SLUG,
  skillDocumentationConcurrencyKey,
  skillDocumentationInputSchema,
} from "./skill-documentation-workflow-input";

export type { SkillDocumentationInput } from "./skill-documentation-workflow-input";

export { collectSkillDocumentationContext } from "./skill-documentation-context";

export type { SkillDocumentationContext } from "./skill-documentation-context";

export { composeSkillDocumentation } from "./compose";

export type { ComposeArgs, ComposedDocumentation } from "./compose";

export { composeSkillDocumentationEmail } from "./email";

export type { SkillDocumentationEmailArgs } from "./email";

export { skillDocumentationWorkflow } from "./skill-documentation";
