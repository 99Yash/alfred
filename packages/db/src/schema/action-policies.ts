import type {
  EffectOutcome,
  IntegrationRules,
  IntegrationSlug,
  JsonValue,
  PolicyMode,
  StoredToolName,
  ToolRiskTier,
} from "@alfred/contracts";
import type { ActionStagingStatus, ApprovalReason } from "@alfred/contracts";
import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createId } from "../helpers";
import { agentRuns } from "./agent";
import { user } from "./auth";

export const userActionPolicies = pgTable("user_action_policies", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  defaultMode: text("default_mode").$type<PolicyMode>().notNull().default("gated"),
  integrationRules: jsonb("integration_rules")
    .$type<IntegrationRules>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  approvalNotifyDelayMs: integer("approval_notify_delay_ms").notNull().default(300_000),
  // Replicache version. A policy write also publishes `policy-bust:u:<userId>`
  // to clear the dispatcher cache (ADR-0034).
  rowVersion: integer("row_version").notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull()
    .$onUpdate(() => new Date()),
});

export const actionStagings = pgTable(
  "action_stagings",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId("as")),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    stepId: text("step_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    toolName: text("tool_name").$type<StoredToolName>().notNull(),
    integration: text("integration").$type<IntegrationSlug>().notNull(),
    riskTier: text("risk_tier").$type<ToolRiskTier>().notNull(),
    proposedInput: jsonb("proposed_input").$type<JsonValue>().notNull(),
    proposedInputHash: text("proposed_input_hash").notNull(),
    // Display-safe copy of `proposed_input` for notifications. `proposed_input` stays raw
    // because resume needs it. NULL on old rows, which fall back to `proposed_input`.
    displayInput: jsonb("display_input").$type<JsonValue>(),
    requiresApproval: boolean("requires_approval").notNull(),
    // Why the row waits on a card (ADR-0130 amendment (c)). The settings that remove such a card
    // are derived from current policy, not stored. NULL on a row with no card, a forced card
    // (`confirm`, a question), and a row from before the column. The column keeps its first name
    // `approval_cause`, so the migration only converts values. Readers parse it.
    approvalReason: jsonb("approval_cause").$type<ApprovalReason>(),
    status: text("status").$type<ActionStagingStatus>().notNull().default("pending"),
    // What the effect did, apart from the approval `status`. `unknown` means it may
    // have been delivered. It never retries and holds the unique index below.
    outcome: text("outcome").$type<EffectOutcome>().notNull().default("planned"),
    // `effect_key` stays the same across retries. `attempt_key` changes on each retry.
    effectKey: text("effect_key").notNull(),
    attemptKey: text("attempt_key").notNull(),
    // Hash of tool, args, and target. Not the tool-call id, so a new id cannot bypass the barrier.
    requestHash: text("request_hash").notNull(),
    // Equals `effect_key` when the provider dedupes writes.
    providerKey: text("provider_key"),
    // The handle of the object that a call made at its provider. `integrations.web.fetch` makes no
    // object, so it keeps its mark of the run's fetch budget here (ADR-0136 decision 4).
    providerRef: text("provider_ref"),
    decidedInput: jsonb("decided_input").$type<JsonValue>(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    rejectReason: text("reject_reason"),
    executedAt: timestamp("executed_at", { withTimezone: true }),
    executeResult: jsonb("execute_result").$type<JsonValue>(),
    // True when the sanitizer stripped NUL or lone surrogates from `executeResult` (ADR-0070).
    // A replay must repeat the "may be incomplete" notice.
    executeSanitized: boolean("execute_sanitized").notNull().default(false),
    // The typed side data the tool returned beside `executeResult` (a surface activation, an
    // artifact id). Written in the same update, so a replay returns what the live call did.
    // NULL when the tool declares none. The tool runtime parses it on replay.
    executeEffects: jsonb("execute_effects").$type<JsonValue>(),
    executeError: jsonb("execute_error").$type<JsonValue>(),
    // Set just before an `unsafe` tool's `execute`. Set with no result means the call started and
    // did not finish, so a reclaim asks the user before it runs the call again. Approve clears it.
    dispatchClaimedAt: timestamp("dispatch_claimed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    notifyAfterAt: timestamp("notify_after_at", { withTimezone: true }),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    rowVersion: integer("row_version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("action_stagings_run_tool_call_idx").on(t.runId, t.toolCallId),
    index("action_stagings_pending_user_idx")
      .on(t.userId, t.status)
      .where(sql`${t.status} = 'pending'`),
    index("action_stagings_run_idx").on(t.runId),
    index("action_stagings_rejected_retry_idx")
      .on(t.runId, t.toolName, t.proposedInputHash)
      .where(sql`${t.status} = 'rejected'`),
    index("action_stagings_recent_rejections_idx")
      .on(t.userId, t.toolName, t.decidedAt.desc())
      .where(sql`${t.status} = 'rejected'`),
    // One unresolved `unknown` effect per (user, request). A retry of it is blocked here.
    uniqueIndex("action_stagings_unknown_effect_idx")
      .on(t.userId, t.requestHash)
      .where(sql`${t.outcome} = 'unknown'`),
  ],
);

export type UserActionPolicy = typeof userActionPolicies.$inferSelect;

export type ActionStaging = typeof actionStagings.$inferSelect;

export type NewActionStaging = typeof actionStagings.$inferInsert;
