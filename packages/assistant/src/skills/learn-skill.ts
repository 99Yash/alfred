import { assertNever } from "@alfred/contracts";
import { z } from "zod";
import type { Workflow } from "@alfred/assistant/execution";
import { proposeSkillRevision, finalizeSkillRun, recordSkillRun } from "./revisions";
import { collectSkillLearnContext, type SkillLearnContext } from "./context";
import {
  distillResultSchema,
  distillSkill,
  SKILL_DISTILL_PROMPTS,
  type DistillSkillResult,
} from "./distill";
import { parsedMentionSchema, type ParsedMention } from "./mentions";
import {
  LEARN_SKILL_WORKFLOW_SLUG,
  learnSkillConcurrencyKey,
  learnSkillWorkflowInputSchema,
} from "./workflow-input";

/**
 * `learn-skill`: sync phase 1 of Learn (ADR-0017).
 * Steps: gather context; one cheap-tier distill call; propose a `distilled` revision. The owner's
 * accept makes it live, renames the skill, and starts `skill-documentation` (`./review`).
 * It proposes no claims: a claim cites evidence in the raw record (ADR-0123).
 * `concurrencyKey` blocks concurrent Learn clicks per skill. Retries are safe: revisions are
 * idempotent. A crash re-bills one cheap call.
 */

// Composed from the owner schemas, so the distill and mention limits apply to stored state.
const distillStateSchema = distillResultSchema.extend({
  mentions: z.array(parsedMentionSchema),
}) satisfies z.ZodType<DistillSkillResult>;

// `satisfies` ties this to `SkillLearnContext`, so a new field fails typecheck instead of being dropped on resume.
const skillLearnContextSchema = z.object({
  userId: z.string(),
  user: z.object({ name: z.string(), email: z.string() }),
  facts: z.array(
    z.object({
      key: z.string(),
      value: z.unknown(),
      confidence: z.number(),
    }),
  ),
  connectedIntegrations: z.array(z.string()),
  existingSkillSlugs: z.array(z.string()),
}) satisfies z.ZodType<SkillLearnContext>;

const stateSchema = learnSkillWorkflowInputSchema.extend({
  context: skillLearnContextSchema.optional(),
  distill: distillStateSchema.optional(),
});

type State = z.infer<typeof stateSchema>;

export const learnSkillWorkflow: Workflow<
  State,
  string,
  unknown,
  z.output<typeof learnSkillWorkflowInputSchema>
> = {
  slug: LEARN_SKILL_WORKFLOW_SLUG,
  name: "Learn skill",
  definitionVersion: 1,
  definitionPrompts: SKILL_DISTILL_PROMPTS,
  description:
    "Sync phase of skill authoring — distill the user's prompt + memory into a v1 skill body (ADR-0017).",
  // From the skills API (create and `/:id/relearn`). No cron.
  trigger: { kind: "manual" },
  initialStep: "gather",
  stateSchema,
  inputSchema: learnSkillWorkflowInputSchema,

  initialState({ input: parsed }) {
    return {
      skillId: parsed.skillId,
      prompt: parsed.prompt,
      reason: parsed.reason,
    };
  },

  // One run per skill; different skills run in parallel.
  concurrencyKey: ({ input }) => learnSkillConcurrencyKey(input.skillId),

  // The UI reads `skill_runs.status`, so close it on any terminal path or the card
  // stays "in progress". Each branch records its own status.
  closure: {
    kind: "client",
    async onTerminal(ctx) {
      switch (ctx.outcome) {
        case "failed":
          await finalizeSkillRun({ agentRunId: ctx.runId, status: "failed" });

          return;
        case "cancelled":
          await finalizeSkillRun({ agentRunId: ctx.runId, status: "cancelled" });

          return;
        default:
          return assertNever(ctx, "learn-skill terminal outcome");
      }
    },
  },

  steps: {
    gather: {
      id: "gather",
      async run(ctx) {
        // Record the run first so the UI shows "in progress". Idempotent on agent_run_id.
        await recordSkillRun({
          userId: ctx.userId,
          skillId: ctx.state.skillId,
          kind: "learn",
          agentRunId: ctx.runId,
        });

        const context = await collectSkillLearnContext(ctx.userId);
        await ctx.log(
          `gather: facts=${context.facts.length} integrations=${context.connectedIntegrations.length} skills=${context.existingSkillSlugs.length}`,
        );

        return {
          kind: "next",
          state: { ...ctx.state, context },
          nextStep: "distill",
        };
      },
    },

    distill: {
      id: "distill",
      async run(ctx) {
        if (!ctx.state.context) {
          throw new Error("[learn-skill] distill entered without context");
        }

        // Stable key so retries of one step share a trace.
        const result = await distillSkill({
          context: ctx.state.context,
          prompt: ctx.state.prompt,
          runId: ctx.runId,
          stepId: "distill",
          idempotencyKey: `learn-skill.distill:${ctx.runId}`,
        });

        await ctx.log(
          `distill: name="${result.suggestedName}" body=${result.body.length}ch mentions=${result.mentions.length}`,
        );

        return {
          kind: "next",
          state: { ...ctx.state, distill: result },
          nextStep: "persist",
        };
      },
    },

    persist: {
      id: "persist",
      async run(ctx) {
        if (!ctx.state.distill) {
          throw new Error("[learn-skill] persist entered without distill output");
        }

        const { distill } = ctx.state;
        const mentions: ParsedMention[] = distill.mentions;

        const proposal = await proposeSkillRevision({
          userId: ctx.userId,
          skillId: ctx.state.skillId,
          kind: "distilled",
          body: distill.body,
          proposedName: distill.suggestedName,
          createdByRunId: ctx.runId,
          metadata: {
            mentions,
            generatedAt: new Date().toISOString(),
            reason: ctx.state.reason,
          },
        });

        await finalizeSkillRun({
          agentRunId: ctx.runId,
          status: "completed",
          producedRevisionId: proposal.revisionId,
        });

        await ctx.log(`persist: revisionId=${proposal.revisionId} review=${proposal.review}`);

        return {
          kind: "done",
          state: ctx.state,
          output: {
            skillId: ctx.state.skillId,
            revisionId: proposal.revisionId,
            review: proposal.review,
            mentionCount: mentions.length,
          },
        };
      },
    },
  },
};
