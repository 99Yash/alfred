import {
  INTEGRATION_SLUGS,
  POLICY_MODES,
  TOOL_RISK_TIERS,
  artifactContentSchema,
  artifactFormatSchema,
  artifactKindSchema,
  artifactStatusSchema,
  briefingGatherSchema,
  briefingClosedLoopSchema,
  briefingSendDecisionSchema,
  briefingSlotSchema,
  briefingStatusSchema,
  emailContributionSchema,
  ianaTimezoneSchema,
  chatAttachmentStatusSchema,
  chatErrorKindSchema,
  chatFollowUpsSchema,
  chatMessageUsageSchema,
  fullBriefingSchema,
  isIntegrationSlug,
  isRecord,
  isToolName,
  pageNoteSchema,
  pageNoteStatementSchema,
  SETTING_CLAIM_PROBLEMS,
  jsonObjectSchema,
  jsonValueSchema,
  memorySourceSchema,
  significanceBandSchema,
  skillRevisionReviewSchema,
  todoCreatedBySchema,
  todoExecutorSchema,
  todoKindSchema,
  todoSourcesSchema,
  todoStatusSchema,
  toolNameSchema,
  triageCategorySchema,
  workflowBlockedSchema,
  migrateTriageCategory,
  approvalReasonSchema,
  cardLineSchema,
  chatConnectNudgesSchema,
  scriptSourcesSchema,
  type IntegrationRule,
  type IntegrationRules,
  type MemorySource,
  type PolicyMode,
  type ToolName,
} from "@alfred/contracts";
import {
  agentRunTriggerKindSchema,
  integrationSlugSchema,
  isoDateTimeStringSchema,
  runStatusSchema,
  workflowTriggerSchema,
  claimAuthorSchema,
  claimEvidenceListSchema,
} from "@alfred/contracts";
import { z } from "zod";

// Do not re-export `isoDateTimeStringSchema`; import it from `@alfred/contracts`.
export { memorySourceSchema, type MemorySource };

/**
 * A stored fact value. Do not narrow it: stored values already use the full shape.
 * Do not give it to a model; use {@link modelFactValueSchema}.
 */
export const factValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(jsonValueSchema),
  jsonObjectSchema,
]);

export type FactValue = z.infer<typeof factValueSchema>;

const factValueScalarSchema = z.union([z.string(), z.number(), z.boolean()]);

/**
 * A non-recursive subset of {@link factValueSchema} for model output.
 * Google's schema converter cannot express a recursive `$ref` and throws,
 * so Gemini extraction failed silently.
 */
export const modelFactValueSchema = z.union([
  factValueScalarSchema,
  z.array(factValueScalarSchema),
  z.record(z.string(), factValueScalarSchema),
]);

export type ModelFactValue = z.infer<typeof modelFactValueSchema>;

export const preferenceValueSchema = z.union([factValueSchema, z.null()]);

export type PreferenceValue = z.infer<typeof preferenceValueSchema>;

export { toolNameSchema };

export const syncedPreferenceSchema = z.object({
  key: z.string(),
  userId: z.string(),
  value: preferenceValueSchema,
  source: memorySourceSchema,
  rowVersion: z.number(),
});

export type SyncedPreference = z.infer<typeof syncedPreferenceSchema>;

export const syncedSkillSchema = z.object({
  id: z.string(),
  userId: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  currentRevisionId: z.string().nullable(),
  status: z.string(),
  isBuiltin: z.boolean(),
  lastInvokedAt: isoDateTimeStringSchema.nullable(),
  rowVersion: z.number(),
  createdAt: isoDateTimeStringSchema,
  updatedAt: isoDateTimeStringSchema.nullable(),
});

export type SyncedSkill = z.infer<typeof syncedSkillSchema>;

export const syncedSkillRevisionSchema = z.object({
  id: z.string(),
  skillId: z.string(),
  userId: z.string(),
  kind: z.string(),
  body: z.string(),
  review: skillRevisionReviewSchema,
  baseRevisionId: z.string().nullable(),
  proposedName: z.string().nullable(),
  metadata: jsonObjectSchema,
  createdByRunId: z.string().nullable(),
  rowVersion: z.number(),
  createdAt: isoDateTimeStringSchema,
});

export type SyncedSkillRevision = z.infer<typeof syncedSkillRevisionSchema>;

export const syncedSkillRunSchema = z.object({
  id: z.string(),
  skillId: z.string(),
  userId: z.string(),
  kind: z.string(),
  agentRunId: z.string(),
  status: runStatusSchema,
  producedRevisionId: z.string().nullable(),
  rowVersion: z.number(),
  startedAt: isoDateTimeStringSchema,
  endedAt: isoDateTimeStringSchema.nullable(),
});

export type SyncedSkillRun = z.infer<typeof syncedSkillRunSchema>;

export const syncedActionStagingSchema = z.object({
  id: z.string(),
  userId: z.string(),
  runId: z.string(),
  workflowSlug: z.string(),
  /** Display name from `workflows.name`; falls back to the slug. */
  workflowName: z.string(),
  /**
   * The chat thread whose Full Autonomy flag governs the run: a chat turn's thread, or the parent
   * thread of a chat sub-agent. `null` for a workflow run. Full Autonomy applies only in a thread
   * (ADR-0130 amendment (c)). Defaults to `null`, so a row cached before the field
   * still parses.
   */
  threadId: z.string().nullable().default(null),
  /** Display-only subset of `agent_runs.trigger`. Never the raw payload or document ids (ADR-0034). */
  trigger: z.object({
    kind: agentRunTriggerKindSchema,
    source: z.string().nullish(),
    type: z.string().nullish(),
    /** The provider kind a raw event run fired under (#990). */
    rawKind: z.string().nullish(),
  }),
  /** The run's brief, cut to 280 chars by the server. */
  brief: z.string().nullable(),
  stepId: z.string(),
  toolCallId: z.string(),
  toolName: toolNameSchema,
  integration: z.enum(INTEGRATION_SLUGS),
  riskTier: z.enum(TOOL_RISK_TIERS),
  proposedInput: z.unknown(),
  requiresApproval: z.boolean(),
  /**
   * Why the card asks (ADR-0130 amendment (c)). The web derives the settings from current policy.
   * `null`: a forced card, or a row from before the column. The `catch` keeps the card on a bad
   * value.
   */
  approvalReason: approvalReasonSchema.nullable().catch(null).default(null),
  /**
   * The call started once and did not finish, so its effect may already exist. Approve runs it
   * again. Defaults to false, so a row cached before this field existed still parses.
   */
  mayHaveRun: z.boolean().default(false),
  status: z.literal("pending"),
  expiresAt: isoDateTimeStringSchema.nullable(),
  notifyAfterAt: isoDateTimeStringSchema.nullable(),
  notifiedAt: isoDateTimeStringSchema.nullable(),
  recentRejection: z
    .object({
      runId: z.string(),
      reason: z.string().nullable(),
      decidedAt: isoDateTimeStringSchema,
    })
    .nullable(),
  rowVersion: z.number(),
  createdAt: isoDateTimeStringSchema,
  updatedAt: isoDateTimeStringSchema.nullable(),
});

export type SyncedActionStaging = z.infer<typeof syncedActionStagingSchema>;

/** A claim that waits for the user. A confirmed one is a statement of a {@link syncedNoteSchema}. */
export const syncedFactSchema = z.object({
  id: z.string(),
  userId: z.string(),
  key: z.string(),
  value: z.unknown(),
  confidence: z.number(),
  status: z.literal("proposed"),
  /** The user said it, or the agent concluded it (ADR-0123). */
  author: claimAuthorSchema,
  /** The links to the raw record. */
  evidence: claimEvidenceListSchema,
  /** Null when the start is unknown. */
  validFrom: isoDateTimeStringSchema.nullable(),
  validUntil: isoDateTimeStringSchema.nullable(),
  supersedesId: z.string().nullable(),
  /**
   * Why Settings cannot take the value now, so the server refuses the confirm (memory.md section 3.3
   * rule 10). Null when a confirm works.
   */
  settingProblem: z.enum(SETTING_CLAIM_PROBLEMS).nullable().default(null).catch(null),
  /** The version of the stored claim. A confirm and a reject carry it as `seenRowVersion`. */
  claimVersion: z.number(),
  /**
   * The version of this entry. It is not always {@link claimVersion}, because `settingProblem` can
   * change when the claim does not.
   */
  rowVersion: z.number(),
  createdAt: isoDateTimeStringSchema,
  updatedAt: isoDateTimeStringSchema.nullable(),
});

export type SyncedFact = z.infer<typeof syncedFactSchema>;

/**
 * A current Note (ADR-0137), as the memory page shows it: the {@link pageNoteSchema} of the server. A
 * statement that the user told Alfred to forget never syncs.
 */
export const syncedNoteSchema = pageNoteSchema.extend({
  userId: z.string(),
  statements: z.array(
    pageNoteStatementSchema.extend({
      /**
       * Null in the browser only, after a local edit, until the server measures the new words. The
       * page does not estimate it.
       */
      size: pageNoteStatementSchema.shape.size.nullable(),
    }),
  ),
  rowVersion: z.number(),
});

export type SyncedNote = z.infer<typeof syncedNoteSchema>;

export type SyncedNoteStatement = SyncedNote["statements"][number];

/**
 * An Instruction in force (ADR-0137 decision 4), as the memory page shows it: one entry for each
 * Instruction that triage and the briefing read, in the user's words. `id` is the Instruction's
 * entry id (a hash of its words and its mailbox), which `instructionForget` takes. It is not a row id.
 */
export const syncedInstructionSchema = z.object({
  id: z.string(),
  userId: z.string(),
  /** The user's words, verbatim. */
  words: z.string(),
  /** When the user last said the words. */
  since: isoDateTimeStringSchema,
  /** The one mailbox the Instruction is for. Null means every mailbox. */
  mailbox: z
    .object({
      accountId: z.string(),
      /** Null when that mailbox is not an active connection now. */
      address: z.string().nullable(),
    })
    .nullable(),
  rowVersion: z.number(),
});

export type SyncedInstruction = z.infer<typeof syncedInstructionSchema>;

/**
 * The gather as the web reads it. The web does not render `provenance` or `official_warnings`, and their
 * closed enums and bounds must not drop the whole briefing row: a stale tab or a rolled-back server
 * can meet a member that its build does not know. So an unreadable field reads as absent. The
 * contract schema stays strict for the server write path.
 *
 * `email.categories` keys from before the triage nine-label rename (triage-theory-v1) still sit in
 * stored rows. A legacy key maps forward; a key that is neither current nor legacy keeps failing,
 * so a corrupt gather still surfaces.
 */
const syncedEmailContributionSchema = z.object({
  categories: z
    .record(z.string(), z.unknown())
    .transform((categories) =>
      Object.fromEntries(
        Object.entries(categories).map(([key, items]) => [
          migrateTriageCategory(key) ?? key,
          items,
        ]),
      ),
    )
    .pipe(emailContributionSchema.shape.categories),
});

const syncedBriefingGatherSchema = briefingGatherSchema.extend({
  email: syncedEmailContributionSchema,
  provenance: briefingGatherSchema.shape.provenance.catch(undefined),
  official_warnings: briefingGatherSchema.shape.official_warnings.catch(undefined),
});

export const syncedBriefingSchema = z.object({
  id: z.string(),
  userId: z.string(),
  briefingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  slot: briefingSlotSchema,
  timezone: ianaTimezoneSchema,
  status: briefingStatusSchema,
  sendDecision: briefingSendDecisionSchema.nullable(),
  gateReason: z.string().nullable(),
  gather: syncedBriefingGatherSchema.nullable(),
  closedLoops: z.array(briefingClosedLoopSchema).default([]),
  breakingSummary: z.string().nullable(),
  fullBriefing: fullBriefingSchema.nullable(),
  model: z.string().nullable(),
  composeFallback: z.boolean(),
  emailSendId: z.string().nullable(),
  rowVersion: z.number(),
  createdAt: isoDateTimeStringSchema,
  updatedAt: isoDateTimeStringSchema.nullable(),
});

export type SyncedBriefing = z.infer<typeof syncedBriefingSchema>;

/** A todo (ADR-0050). The pull window drops `dismissed` rows and keeps `done` rows for 2 days. */
export const syncedTodoSchema = z.object({
  id: z.string(),
  userId: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: todoStatusSchema,
  createdBy: todoCreatedBySchema,
  executor: todoExecutorSchema,
  kind: todoKindSchema,
  assist: z.string().nullable(),
  sources: todoSourcesSchema,
  agentRunId: z.string().nullable(),
  completedAt: isoDateTimeStringSchema.nullable(),
  position: z.number().nullable(),
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  rowVersion: z.number(),
  createdAt: isoDateTimeStringSchema,
  updatedAt: isoDateTimeStringSchema.nullable(),
});

export type SyncedTodo = z.infer<typeof syncedTodoSchema>;

export const syncedChatThreadSchema = z.object({
  id: z.string(),
  userId: z.string(),
  title: z.string().nullable(),
  lastMessageAt: isoDateTimeStringSchema.nullable(),
  // Defaulted so older cached rows still parse.
  pinned: z.boolean().default(false),
  // Chat full autonomy (ADR-0069 amendment). Defaulted so older cached rows still parse.
  fullAutonomy: z.boolean().default(false),
  rowVersion: z.number(),
  createdAt: isoDateTimeStringSchema,
  updatedAt: isoDateTimeStringSchema.nullable(),
});

export type SyncedChatThread = z.infer<typeof syncedChatThreadSchema>;

/** A tool card on a finished assistant turn. */
export const syncedChatToolCallSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  status: z.enum(["succeeded", "failed"]),
  argsPreview: z.string().optional(),
  resultPreview: z.string().optional(),
  /** `resultPreview` was pruned. A pruned preview still parses, so readers cannot tell otherwise. */
  resultTruncated: z.boolean().optional(),
  /** The sanitizer stripped non-text bytes from the result (ADR-0070). Optional so older rows still parse. */
  sanitized: z.boolean().optional(),
  /** The narration segment this call follows. Defaulted so older rows still parse. */
  segmentIndex: z.number().default(0),
  /** The call was refused before it ran. Persisted only beside a `connectNudges` entry. */
  nonExecution: z.boolean().optional(),
  /**
   * Set on a connection-health bounce, on a call that failed with a connect or reconnect fix, or on
   * a script whose reads failed so (ADR-0138), so a reload can offer the repairs again. An
   * unreadable offer drops alone. The `catch` stops a bad list from dropping the whole message.
   */
  connectNudges: chatConnectNudgesSchema.optional().catch(undefined),
  /**
   * Set only after a card: why it asked (ADR-0130 amendment (c)). `null` means an unreadable
   * reason. The `catch` stops it from dropping the whole message.
   */
  approvalReason: approvalReasonSchema.nullable().optional().catch(null),
  /**
   * The web pages of a `system.code_run` script (ADR-0124). The preview prunes them, so they ride
   * apart. The `catch` stops a bad value from dropping the whole message.
   */
  scriptSources: scriptSourcesSchema.optional().catch(undefined),
  /**
   * The model line of an `alfred.record.find` card (owner decision, 2026-12-11). The web shows it
   * as text in place of the code line. A bad line drops alone, and the card keeps the code line.
   */
  cardLine: cardLineSchema.optional().catch(undefined),
});

export type SyncedChatToolCall = z.infer<typeof syncedChatToolCallSchema>;

/** A closed narration segment captured on a finished assistant turn. */
export const syncedChatNarrationSchema = z.object({
  index: z.number(),
  text: z.string(),
});

export type SyncedChatNarration = z.infer<typeof syncedChatNarrationSchema>;

/** A chat message. The client writes `user` rows; the worker writes `assistant` rows when a turn ends. */
export const syncedChatMessageSchema = z.object({
  id: z.string(),
  userId: z.string(),
  threadId: z.string(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  // The `.default(null)` fields below let older cached rows still parse.
  reasoning: z.string().nullable().default(null),
  reasoningMs: z.number().nullable().default(null),
  status: z.enum(["complete", "failed"]),
  /**
   * Why a failed turn failed. Null on complete rows, on older rows, and on a kind this
   * build does not know (a stale tab after a deploy, or a server rolled back past a
   * newer row), so the row still parses and renders the reader's no-kind failure copy.
   * `.default` keeps the input key optional; `.catch` alone makes it required in zod 4.
   */
  errorKind: chatErrorKindSchema.nullable().default(null).catch(null),
  toolCalls: z.array(syncedChatToolCallSchema).nullable(),
  /** Interleaved with `toolCalls` by `segmentIndex`. */
  narration: z.array(syncedChatNarrationSchema).nullable().default(null),
  usage: chatMessageUsageSchema.nullable().default(null),
  /** Next-prompt suggestions. A list that breaks the contract's caps reads as none. */
  followUps: chatFollowUpsSchema.nullable().default(null).catch(null),
  runId: z.string().nullable(),
  rowVersion: z.number(),
  createdAt: isoDateTimeStringSchema,
  updatedAt: isoDateTimeStringSchema.nullable(),
});

export type SyncedChatMessage = z.infer<typeof syncedChatMessageSchema>;

/**
 * Display metadata for one chat attachment (ADR-0065). Bytes load through
 * `/api/chat/attachments/:id/content`. The storage key and `degraded_text` stay on the server.
 */
export const syncedChatAttachmentSchema = z.object({
  id: z.string(),
  messageId: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number().int().nonnegative(),
  position: z.number().int().nonnegative().default(0),
  status: chatAttachmentStatusSchema,
  rowVersion: z.number(),
  createdAt: isoDateTimeStringSchema,
  updatedAt: isoDateTimeStringSchema.nullable(),
});

export type SyncedChatAttachment = z.infer<typeof syncedChatAttachmentSchema>;

/**
 * An agent artifact (ADR-0075). The boss rewrites the row as it writes, so pages appear live.
 * `content` is null on a new `generating` row. `storageKey` stays on the server.
 */
export const syncedArtifactSchema = z.object({
  id: z.string(),
  userId: z.string(),
  threadId: z.string(),
  runId: z.string().nullable().default(null),
  messageId: z.string().nullable().default(null),
  kind: artifactKindSchema,
  format: artifactFormatSchema.nullable().default(null),
  title: z.string(),
  status: artifactStatusSchema,
  content: artifactContentSchema.nullable().default(null),
  rowVersion: z.number(),
  createdAt: isoDateTimeStringSchema,
  updatedAt: isoDateTimeStringSchema.nullable(),
});

export type SyncedArtifact = z.infer<typeof syncedArtifactSchema>;

/**
 * A thread's triage tag (ADR-0025). Split on `source`: only `auto` tags carry classifier
 * fields, and only `user` tags carry `overriddenAt`.
 */
const triageTagSharedSchema = {
  /** Gmail `source_thread_id`. Also the IDB key. */
  threadId: z.string(),
  userId: z.string(),
  category: triageCategorySchema,
  /** The latest classified `documents.id`. Not a foreign key. */
  documentId: z.string().nullable(),
  /** Null until the label is reconciled. */
  appliedLabelId: z.string().nullable(),
  /** Sender significance at classify time (ADR-0064). Only dims the row; never changes the tag. */
  senderSignificanceBand: significanceBandSchema.nullable().default(null),
  rowVersion: z.number(),
  updatedAt: isoDateTimeStringSchema.nullable(),
};

export const syncedTriageTagSchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("auto"),
    confidence: z.number().min(0).max(1),
    rationale: z.string().nullable(),
    classifiedAt: isoDateTimeStringSchema,
    ...triageTagSharedSchema,
  }),
  z.object({
    source: z.literal("user"),
    overriddenAt: isoDateTimeStringSchema,
    ...triageTagSharedSchema,
  }),
]);

export type SyncedTriageTag = z.infer<typeof syncedTriageTagSchema>;

export const policyModeSchema = z.enum(POLICY_MODES);

const serverToolRuleSchema = z.object({
  mode: policyModeSchema,
  descriptorHash: z.string().min(1),
});

const rawIntegrationRuleSchema = z.object({
  mode: policyModeSchema.optional(),
  toolOverrides: z.record(z.string(), policyModeSchema).optional(),
  serverToolOverrides: z
    .record(z.string(), z.record(z.string(), serverToolRuleSchema))
    .optional()
    // A malformed map drops only the rules on server tools, not the integration's mode.
    .catch(undefined),
});

function normalizeToolOverrides(
  toolOverrides: Record<string, PolicyMode> | undefined,
): IntegrationRule["toolOverrides"] {
  const filtered: Partial<Record<ToolName, PolicyMode>> = {};

  for (const [toolName, mode] of Object.entries(toolOverrides ?? {})) {
    if (isToolName(toolName)) filtered[toolName] = mode;
  }

  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

export const integrationRuleSchema: z.ZodType<IntegrationRule> = rawIntegrationRuleSchema.transform(
  (rule) => {
    const toolOverrides = normalizeToolOverrides(rule.toolOverrides);

    const serverToolOverrides = Object.fromEntries(
      Object.entries(rule.serverToolOverrides ?? {}).filter(
        ([, rules]) => Object.keys(rules).length > 0,
      ),
    );

    return {
      ...(rule.mode ? { mode: rule.mode } : {}),
      ...(toolOverrides ? { toolOverrides } : {}),
      ...(Object.keys(serverToolOverrides).length > 0 ? { serverToolOverrides } : {}),
    };
  },
);

function normalizeIntegrationRules(rawRules: unknown): IntegrationRules {
  if (!isRecord(rawRules)) return {};
  const rules: IntegrationRules = {};

  for (const [slug, rawRule] of Object.entries(rawRules)) {
    if (!isIntegrationSlug(slug)) continue;
    const result = integrationRuleSchema.safeParse(rawRule);

    if (result.success) rules[slug] = result.data;
  }

  return rules;
}

export const syncedActionPolicySchema = z.object({
  userId: z.string(),
  defaultMode: policyModeSchema,
  integrationRules: z.record(z.string(), z.unknown()).transform(normalizeIntegrationRules),
  approvalNotifyDelayMs: z.number(),
  rowVersion: z.number(),
});

export type SyncedActionPolicy = z.infer<typeof syncedActionPolicySchema>;

export const workflowStatusSchema = z.enum(["active", "draft", "paused", "archived"]);

export type WorkflowStatus = z.infer<typeof workflowStatusSchema>;

/** A workflow. Built-ins sync too, but the editor treats them as read-only. */
export const syncedWorkflowSchema = z.object({
  id: z.string(),
  userId: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  trigger: workflowTriggerSchema,
  brief: z.string().nullable(),
  allowedIntegrations: z.array(integrationSlugSchema),
  currentRevisionId: z.string().nullable(),
  publishedRevisionId: z.string().nullable(),
  blocked: workflowBlockedSchema.nullable(),
  status: workflowStatusSchema,
  isBuiltin: z.boolean(),
  lastRunAt: isoDateTimeStringSchema.nullable(),
  lastRunStatus: z.string().nullable(),
  nextRunAt: isoDateTimeStringSchema.nullable(),
  rowVersion: z.number(),
  createdAt: isoDateTimeStringSchema,
  updatedAt: isoDateTimeStringSchema.nullable(),
});

export type SyncedWorkflow = z.infer<typeof syncedWorkflowSchema>;
