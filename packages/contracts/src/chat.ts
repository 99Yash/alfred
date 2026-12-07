import { z } from "zod";
import { credentialRepairSchema, repairNeedKey, repairTargetKey } from "./app-errors/repair";
import { credentialProviderOf, INTEGRATION_SLUGS, isLiveProviderSlug } from "./integrations";

/** The chat depth the user picks. `@alfred/ai`'s `route` maps each tier to a model. */
export const chatModelTierValues = ["standard", "deep"] as const;

export type ChatModelTier = (typeof chatModelTierValues)[number];

export const chatModelTierSchema = z.enum(chatModelTierValues);

/** The AI SDK `reasoning` levels, without `provider-default` (not a level). */
export const chatEffortValues = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ChatEffort = (typeof chatEffortValues)[number];

export const chatEffortSchema = z.enum(chatEffortValues);

/**
 * Why a chat turn failed. The server maps the raw error to a kind and never sends
 * the raw text, because it leaks vendor URLs.
 *   - `attachment`: an image in this turn is unreadable. Retry without it.
 *   - `attachment_history`: an image in an earlier turn is unreadable. The transcript
 *     replays it each turn, so only a new chat fixes it.
 *   - `spend_limited`: the model provider rejected the call for money (spend cap,
 *     usage limit, credit balance). A retry fails until the budget is raised, so the
 *     client offers none.
 *   - `timeout`: the stream ceiling stopped the turn after one automatic retry.
 *   - `too_long`: over the context limit. The tool-loop cap lands the turn instead.
 */
export const chatErrorKindValues = [
  "attachment",
  "attachment_history",
  "overloaded",
  "rate_limited",
  "spend_limited",
  "timeout",
  "too_long",
  "generic",
] as const;

export type ChatErrorKind = (typeof chatErrorKindValues)[number];

export const chatErrorKindSchema = z.enum(chatErrorKindValues);

/**
 * The repair the chat offers when a tool call is refused for connection health, or fails with a
 * `connect` or `reconnect` fix (ADR-0138). `integration` is what the user sees. A reconnect
 * names its credential and its need (ADR-0138 amendment 2026-12-07, decision 1), so the offer
 * repairs that credential and hides only when that credential is usable again. A connect has no
 * row to name: its target is the provider of `integration`. A stored reconnect from before the
 * amendment has no `repair` and fails the parse.
 */
export const chatConnectNudgeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("connect"), integration: z.enum(INTEGRATION_SLUGS) }),
  z.object({
    action: z.literal("reconnect"),
    integration: z.enum(INTEGRATION_SLUGS),
    repair: credentialRepairSchema,
  }),
]);

export type ChatConnectNudge = z.infer<typeof chatConnectNudgeSchema>;

/**
 * A stored or streamed list of offers. An offer that does not parse (a slug this build lacks, or a
 * reconnect from before the amendment with no `repair`) drops alone, not the list.
 */
export const chatConnectNudgesSchema = z
  .array(chatConnectNudgeSchema.nullable().catch(null))
  .transform((nudges) => nudges.filter((nudge) => nudge !== null));

/**
 * One key for each fact: a connect of one integration, or one need of one integration on one
 * target. Two failures with the same fact count one time. Two needs of one target keep both, so
 * a repair of one need cannot hide the other (ADR-0138 amendment 2026-12-07, decision 1).
 */
export function connectNudgeKey(nudge: ChatConnectNudge): string {
  return nudge.action === "connect"
    ? `connect:${nudge.integration}`
    : `${repairTargetKey(nudge.repair.target)}|${nudge.integration}|${repairNeedKey(nudge.repair.need)}`;
}

/**
 * The key of one offer row: a connect for each provider (one consent connects every product of
 * the provider), a reconnect for each target. The rows group the facts by this key.
 */
export function connectNudgeGroupKey(nudge: ChatConnectNudge): string {
  if (nudge.action === "reconnect") return repairTargetKey(nudge.repair.target);

  return isLiveProviderSlug(nudge.integration)
    ? `connect:${credentialProviderOf(nudge.integration)}`
    : `connect:${nudge.integration}`;
}

/** The facts of one turn, one for each key, in the order of first appearance. */
export function mergeConnectNudges(
  into: Map<string, ChatConnectNudge>,
  nudges: readonly ChatConnectNudge[],
): void {
  for (const nudge of nudges) {
    const key = connectNudgeKey(nudge);

    if (!into.has(key)) into.set(key, nudge);
  }
}

/** One agent's share of a turn's spend. `subId` is `null` for the boss. */
export const chatMessageAgentUsageSchema = z.object({
  subId: z.string().nullable(),
  calls: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
});

export type ChatMessageAgentUsage = z.infer<typeof chatMessageAgentUsageSchema>;

/**
 * Usage and cost for one assistant turn, rolled up from `api_call_log` at finalize.
 * Totals include sub-agent runs, which carry most of the spend.
 */
export const chatMessageUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  /**
   * Input tokens written into the prompt cache. Billed above plain input, so a miss
   * costs more than no cache. `null` means not recorded, not zero.
   */
  cacheWriteInputTokens: z.number().int().nonnegative().nullable().default(null),
  /** Model time only (request to stream end), so `outputTokens / modelLatencyMs` is throughput. */
  modelLatencyMs: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative(),
  calls: z.number().int().nonnegative(),
  /**
   * Models that served the turn, most-used first. `fallback` counts calls a
   * `withFallback` cascade degraded; `primary` is the model that failed, if recorded.
   * Read from metering rows, because the route table can change which model is primary.
   */
  models: z
    .array(
      z.object({
        model: z.string(),
        calls: z.number().int().positive(),
        fallback: z
          .object({ primary: z.string().nullable(), calls: z.number().int().positive() })
          .nullable()
          .default(null),
      }),
    )
    .default([]),
  /** The effort the route asked for. A fallback leg may have run some calls lower. */
  effort: chatEffortSchema.default("medium"),
  /** Cost per agent, most expensive first. Empty means unknown, not zero. */
  agents: z.array(chatMessageAgentUsageSchema).default([]),
});

export type ChatMessageUsage = z.infer<typeof chatMessageUsageSchema>;

export const CHAT_FOLLOW_UP_LIMIT = 3;

const CHAT_FOLLOW_UP_MAX_CHARS = 120;

/**
 * One next-prompt suggestion (ADR-0112). The dash rule lives here, not in the
 * caller, so the sync read holds the same invariant as the server write.
 */
export const chatFollowUpSchema = z
  .string()
  .trim()
  .min(1)
  .max(CHAT_FOLLOW_UP_MAX_CHARS)
  .refine((s) => !/[—–]/.test(s), {
    message: "Follow-up prompts cannot contain em or en dashes",
  });

/**
 * Next-prompt suggestions on a completed reply (ADR-0112). The server parses before it
 * writes; the sync read parses again, so a bad stored list reads as none.
 */
export const chatFollowUpsSchema = z.array(chatFollowUpSchema).min(1).max(CHAT_FOLLOW_UP_LIMIT);

/**
 * Turn start response. `busy` is not an error: another message's run is in flight,
 * so the client keeps this one queued and retries after `runId` ends.
 * `started.runId` is `null` only when the run row could not be re-read after a race.
 */
export const turnStartResponseSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("started"),
    runId: z.string().nullable(),
    assistantMessageId: z.string().min(1),
  }),
  z.object({
    outcome: z.literal("busy"),
    runId: z.string().nullable(),
  }),
]);

export type TurnStartResponse = z.infer<typeof turnStartResponseSchema>;

/** @deprecated Use `turnStartResponseSchema`. */
export const turnKickResponseSchema = turnStartResponseSchema;

/** @deprecated Use `TurnStartResponse`. */
export type TurnKickResponse = TurnStartResponse;

/** Most turns that may wait while a reply streams. */
export const MAX_QUEUED_TURNS = 10;

/** True when a turn has no text, files, retried attachments, or artifact target. */
export function isEmptyChatTurnInput(input: {
  content: string;
  hasFiles: boolean;
  artifactTargetId?: string | undefined;
  retryAttachmentIds?: string[] | undefined;
}): boolean {
  const hasText = input.content.trim().length > 0;
  const hasArtifact = Boolean(input.artifactTargetId);
  const hasRetry = Boolean(input.retryAttachmentIds && input.retryAttachmentIds.length > 0);

  return !hasText && !input.hasFiles && !hasArtifact && !hasRetry;
}
