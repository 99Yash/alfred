import { z } from "zod";
import type { CredentialRepair } from "./app-errors/repair";
import type {
  CredentialProofRow,
  CredentialProvider,
  LoadableIntegrationSlug,
  SupportedPassthroughSlug,
} from "./integrations";

/** One `integration_credentials` row, as the availability policy reads it. */
export interface ProviderAvailability extends CredentialProofRow {
  credentialId: string;
  accountId: string;
  scopes: Set<string>;
  installationId: string | null;
  accountLabel: string | null;
  metadata: unknown;
}

/** `needs_reauth` when no row passes the connected rule. No rows at all is `null` at the use site. */
export const integrationHealthSchema = z.enum(["active", "needs_reauth"]);

export type IntegrationHealth = z.infer<typeof integrationHealthSchema>;

export interface IntegrationAvailability {
  health: IntegrationHealth | null;
  accountLabel: string | null;
}

/** Trimmed label, or `null` when blank. */
export function credentialAccountLabel(
  row: Pick<ProviderAvailability, "accountLabel">,
): string | null {
  return row.accountLabel?.trim() || null;
}

/**
 * Rows by provider. A slug that is not a provider, such as `gmail`, fails to compile.
 * Delivery health readers take this map so they reuse the caller's rows.
 */
export type CredentialRowsByProvider = ReadonlyMap<
  CredentialProvider,
  readonly ProviderAvailability[]
>;

export interface IntegrationAvailabilitySnapshot {
  integrations: ReadonlyMap<LoadableIntegrationSlug, IntegrationAvailability>;
  providers: CredentialRowsByProvider;
  /** Off by default. */
  passthroughEnabled: ReadonlyMap<SupportedPassthroughSlug, boolean>;
  /**
   * ADR-0124: chat reads through `system.code_run`. On by default (amendment 2026-11-19). Only an
   * explicit off value of the `CODE_MODE_READ_PATH_FEATURE_KEY` preference turns it off.
   */
  codeModeReadPath?: boolean;
}

/** Hidden per-user off switch for ADR-0124. A missing row means on. No settings UI. */
export const CODE_MODE_READ_PATH_FEATURE_KEY = "feature.internal.code_mode_read_path";

export const TOOL_UNAVAILABILITY_CODES = [
  "not_allowed",
  "wrong_caller",
  "requires_thread",
  "not_connected",
  "needs_reauth",
  "missing_scope",
  "feature_disabled",
] as const;

export type ToolUnavailabilityCode = (typeof TOOL_UNAVAILABILITY_CODES)[number];

export type ToolAvailabilityResult =
  | { available: true }
  | {
      available: false;
      code: ToolUnavailabilityCode;
      reason: string;
      /** The row that a `needs_reauth` refusal must repair (ADR-0138 amendment 2026-12-07). */
      repair?: CredentialRepair;
    };
