/**
 * Wire shapes for `GET /api/integrations` (ADR-0093) and `GET /api/integrations/raw-kinds/:slug`.
 * `integrations` has every live slug, so readers need no fallback. Timestamps are ISO strings.
 */

import { z } from "zod";
import { accountRepairTargetSchema, credentialRepairSchema } from "./app-errors/repair";
import { integrationHealthSchema } from "./integration-availability";
import {
  CREDENTIAL_PROVIDERS,
  isGoogleSlug,
  LIVE_PROVIDER_SLUGS,
  type GoogleSlug,
} from "./integrations";
import { mcpConnectionRepairValues, mcpConnectionStatusSchema } from "./mcp";

/** One credential row that proves its integration connected: the disconnect target. */
export const connectedAccountSchema = z.object({
  id: z.string(),
  /** The row's trimmed label, or its account id when the provider gave none. */
  accountLabel: z.string(),
  connectedAt: z.string(),
  /** Gmail only: the poll found mail that push did not deliver. `null` does not prove push works. */
  pushStale: z
    .object({
      since: z.iso.datetime(),
      baseline: z.enum(["push-received", "watch-installed"]),
    })
    .nullable(),
});

export type ConnectedAccount = z.infer<typeof connectedAccountSchema>;

/**
 * `health`: `null` with no row, `needs_reauth` when no row passes the connected rule, else `active`.
 * `accounts` holds the passing rows, oldest first.
 */
export const integrationConnectionSchema = z.object({
  health: integrationHealthSchema.nullable(),
  accounts: z.array(connectedAccountSchema),
});

export type IntegrationConnection = z.infer<typeof integrationConnectionSchema>;

/**
 * An `active` credential row and the live slugs whose connected rule it fails,
 * for example Google scopes the user unchecked.
 */
export const activeCredentialSchema = z.object({
  accountId: z.string(),
  /** The row's trimmed label, `null` when the provider gave none. */
  accountLabel: z.string().nullable(),
  missing: z.array(z.enum(LIVE_PROVIDER_SLUGS)),
});

export type ActiveCredential = z.infer<typeof activeCredentialSchema>;

/** A Google account as a repair target: the consent opens on its address and binds its id. */
export const googleAccountTargetSchema = accountRepairTargetSchema.extend({
  provider: z.literal("google"),
});

export type GoogleAccountTarget = z.infer<typeof googleAccountTargetSchema>;

/**
 * Why a Google account needs the user (ADR-0138 amendment 2026-12-07, decision 1).
 * - `reauth`: the sign-in failed. The sidebar counts it (ADR-0100 amendment 2026-12-08).
 * - `scopes`: the sign-in works, but the grant lacks the permission of a product. The account
 *   details show it. The sidebar does not count it.
 */
export const GOOGLE_ACCOUNT_REPAIR_REASONS = ["reauth", "scopes"] as const;

export type GoogleAccountRepairReason = (typeof GOOGLE_ACCOUNT_REPAIR_REASONS)[number];

/**
 * One Google account that cannot serve each of its products, decided by the credential owner.
 * Each account is its own target, so a healthy account does not hide an account that failed.
 */
export const googleAccountRepairSchema = z.object({
  /** The credential row, so the account details can disconnect it. */
  credentialId: z.string().min(1),
  target: googleAccountTargetSchema,
  reason: z.enum(GOOGLE_ACCOUNT_REPAIR_REASONS),
  /** The Google products that this account cannot serve now: each one for `reauth`. */
  integrations: z.array(z.custom<GoogleSlug>(isGoogleSlug)),
  /**
   * The Google Workspace MCP connections that borrow this account and fail with it. Only on a
   * `reauth`: the Reconnect of the account repairs them, so they get no row of their own.
   */
  mcpConnectionIds: z.array(z.string().min(1)),
});

export type GoogleAccountRepair = z.infer<typeof googleAccountRepairSchema>;

/**
 * A connected integration whose deliveries stopped (ADR-0100). A silent source cannot
 * report itself, so the server checks. Listed only when the user can fix it here.
 */
export const deliveryAlertSchema = z.object({
  /** The credential behind this briefing alert, when the source names one (ADR-0138). */
  credentialRepair: credentialRepairSchema.optional(),
  /** The integration to reconnect. An integration slug, not an event source (ADR-0097). */
  integration: z.enum(LIVE_PROVIDER_SLUGS),
  /** The sentence from the source's health check. */
  reason: z.string().min(1).max(200),
});

export type DeliveryAlert = z.infer<typeof deliveryAlertSchema>;

/** Bound on a stored error carried as a fact. The web parses the whole body, so it must fit. */
export const MCP_ALERT_ERROR_MAX = 500;

/**
 * An MCP connection the user must repair (ADR-0100 amendment 2026-10-28, item 4). It is not a
 * {@link DeliveryAlert} arm: an older web bundle parses `deliveryAlerts` strictly, so a new arm
 * there would fail its whole status parse. A sibling list is stripped by that bundle instead.
 *
 * Facts only, no sentence. A model writes the words for the briefing and the alert email from
 * these facts, and the web renders them as labels.
 */
export const mcpConnectionAlertSchema = z.object({
  /** The credential behind this briefing alert, when the source names one (ADR-0138). */
  credentialRepair: credentialRepairSchema.optional(),
  connectionId: z.string().min(1),
  /** The connection's own label. User data, not copy. */
  label: z.string().min(1),
  status: mcpConnectionStatusSchema,
  /** A sealed OAuth secret does not open with the current key, so the saved sign-in is dead. */
  credentialUnopenable: z.boolean(),
  /** Scopes the server needs that the grant lacks: the built-in baseline and any server demand. */
  missingScopes: z.array(z.string().min(1)),
  /** `mcp_connections.last_error`, sanitized and bounded. A diagnostic fact, not copy. */
  lastError: z.string().max(MCP_ALERT_ERROR_MAX).nullable(),
  lastConnectedAt: z.iso.datetime().nullable(),
  /**
   * What repairs it (ADR-0100 amendment 2026-12-12). `none_by_user`: a reconnect cannot, so no
   * surface offers one. A missing or unknown value reads as `reconnect`, so a new reader parses an
   * older payload and an older reader still parses the whole status when a newer server adds a
   * value. `.default` stays before `.catch` so the key stays optional on input (zod 4).
   */
  repair: z.enum(mcpConnectionRepairValues).default("reconnect").catch("reconnect"),
});

export type McpConnectionAlert = z.infer<typeof mcpConnectionAlertSchema>;

export const integrationStatusSchema = z.object({
  integrations: z.record(z.enum(LIVE_PROVIDER_SLUGS), integrationConnectionSchema),
  /** Only providers with an `active` row. Rows oldest first. */
  providers: z.partialRecord(z.enum(CREDENTIAL_PROVIDERS), z.array(activeCredentialSchema)),
  /** Defaults to empty so a new web bundle can parse an old server's response. */
  deliveryAlerts: z.array(deliveryAlertSchema).default([]),
  /** Defaults to empty for the same reason. */
  mcpAlerts: z.array(mcpConnectionAlertSchema).default([]),
  /** Oldest first. Defaults to empty for the same reason. An old web bundle strips it. */
  googleAccountRepairs: z.array(googleAccountRepairSchema).default([]),
});

export type IntegrationStatus = z.infer<typeof integrationStatusSchema>;

/** A provider kind the event registry does not name, as seen in raw receipts (ADR-0097). */
export const rawReceiptKindSchema = z.object({
  /** Verbatim, for example `issue_comment.created`. */
  kind: z.string(),
  count: z.number().int().nonnegative(),
  lastSeenAt: z.string(),
});

export type RawReceiptKind = z.infer<typeof rawReceiptKindSchema>;

/** `kinds` is most recently seen first. */
export const rawReceiptInventorySchema = z.object({
  kinds: z.array(rawReceiptKindSchema),
  embedding: z.object({
    dailyCap: z.number().int().positive(),
    cappedCount: z.number().int().nonnegative(),
  }),
});

export type RawReceiptInventory = z.infer<typeof rawReceiptInventorySchema>;
