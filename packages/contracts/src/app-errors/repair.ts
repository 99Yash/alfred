/**
 * The exact thing that a reconnect repairs, and what it needs (ADR-0138 amendment 2026-12-07,
 * decision 1). The slug of a failure names what the user sees. The target names the credential
 * that failed, so a second account or another permission of the same integration cannot hide the
 * offer, and the check "is it usable again" reads that one credential.
 */
import { z } from "zod";
import {
  CREDENTIAL_PROVIDERS,
  INTEGRATION_SLUGS,
  type CredentialProvider,
  type ScopeRule,
} from "../integrations";
import { EVENT_SOURCES } from "../event-triggers";

/**
 * One credential row, named by its address. `address` is the row's label (an email for Google),
 * or its account id when the provider gave no label.
 */
export const accountRepairTargetSchema = z.object({
  kind: z.literal("account"),
  provider: z.enum(CREDENTIAL_PROVIDERS),
  accountId: z.string().min(1),
  address: z.string().min(1),
});

/** An account target. `P` narrows the provider, so a reader of one provider needs no branch. */
export type AccountRepairTarget<P extends CredentialProvider = CredentialProvider> = z.infer<
  typeof accountRepairTargetSchema
> & { provider: P };

/**
 * - `account`: one credential row ({@link accountRepairTargetSchema}).
 * - `mcp_connection`: one `mcp_connections` row.
 */
export const repairTargetSchema = z.discriminatedUnion("kind", [
  accountRepairTargetSchema,
  z.object({ kind: z.literal("mcp_connection"), connectionId: z.string().min(1) }),
]);

export type RepairTarget = z.infer<typeof repairTargetSchema>;

const scopeListSchema = z.array(z.string().min(1)).min(1);

/** A `ScopeRule` on the wire. An `anyOf` keeps its alternatives, so any one of them repairs it. */
export const scopeRuleSchema: z.ZodType<ScopeRule> = z.union([
  z.object({ anyOf: scopeListSchema }).strict(),
  z.object({ allOf: scopeListSchema }).strict(),
]);

/**
 * `reauth`: the sign-in is dead. `scopes`: the sign-in works, but the grant fails these rules.
 * Each rule must hold (`unmetScopeRule` gives one rule for each read that failed). `delivery`:
 * the credential is healthy, but the provider's events do not reach Alfred — for example a
 * lapsed Gmail watch. No credential change repairs it, so the check reads delivery health, not
 * the credential (ADR-0138 amendment: the need names what the repair must satisfy).
 */
export const repairNeedSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("reauth") }),
  z.object({ kind: z.literal("scopes"), rules: z.array(scopeRuleSchema).min(1) }),
  z.object({ kind: z.literal("delivery"), source: z.enum(EVENT_SOURCES) }),
]);

export type RepairNeed = z.infer<typeof repairNeedSchema>;

export const credentialRepairSchema = z.object({
  target: repairTargetSchema,
  need: repairNeedSchema,
});

export type CredentialRepair = z.infer<typeof credentialRepairSchema>;

/** One key for each target, so two failures of one credential give one offer. */
export function repairTargetKey(target: RepairTarget): string {
  return target.kind === "account"
    ? `account:${target.provider}:${target.accountId}`
    : `mcp_connection:${target.connectionId}`;
}

/** One key for each need, so the same need from two failures counts one time. */
export function repairNeedKey(need: RepairNeed): string {
  if (need.kind === "reauth") return "reauth";

  if (need.kind === "delivery") return `delivery:${need.source}`;

  return `scopes:${need.rules.map(scopeRuleKey).toSorted().join(";")}`;
}

/** The kind of the rule, then its scopes in order. */
function scopeRuleKey(rule: ScopeRule): string {
  const [kind, scopes] = "anyOf" in rule ? ["anyOf", rule.anyOf] : ["allOf", rule.allOf];

  return [kind, ...scopes.toSorted()].join(" ");
}

/** The target of a credential row. It keeps the provider of the row. */
export function accountRepairTarget<P extends CredentialProvider>(row: {
  provider: P;
  accountId: string;
  accountLabel: string | null;
}): AccountRepairTarget<P> {
  const label = row.accountLabel?.trim();

  return {
    kind: "account",
    provider: row.provider,
    accountId: row.accountId,
    address: label ? label : row.accountId,
  };
}

/** The repair of a credential row that failed. */
export function accountRepair(
  row: { provider: CredentialProvider; accountId: string; accountLabel: string | null },
  need: RepairNeed,
): CredentialRepair {
  return { target: accountRepairTarget(row), need };
}

/**
 * One question to the credential owner: is this repair done (ADR-0138 amendment 2026-12-07,
 * decision 1)? A `connect` asks for the provider of its integrations. A `reconnect` asks for one
 * target and every need that its offers still carry. The server answers; the browser does not
 * rebuild the answer from status reads.
 */
export const repairCheckItemSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("connect"),
    integrations: z.array(z.enum(INTEGRATION_SLUGS)).min(1),
  }),
  z.object({
    action: z.literal("reconnect"),
    integrations: z.array(z.enum(INTEGRATION_SLUGS)).min(1),
    target: repairTargetSchema,
    needs: z.array(repairNeedSchema).min(1),
  }),
]);

export type RepairCheckItem = z.infer<typeof repairCheckItemSchema>;

/** The offers of one bubble. More than this is a fault, not a chat. */
export const REPAIR_CHECK_MAX_ITEMS = 50;

export const repairCheckRequestSchema = z.object({
  items: z.array(repairCheckItemSchema).min(1).max(REPAIR_CHECK_MAX_ITEMS),
});

/**
 * - `usable`: the target is healthy and holds each need. The offer hides.
 * - `needs_repair`: the offer stays.
 * - `unknown`: the owner could not read the target. The offer stays, with a way to check again.
 * - `gone`: nothing is left to repair (the MCP connection was removed). The offer hides.
 */
export const REPAIR_STATES = ["usable", "needs_repair", "unknown", "gone"] as const;

export type RepairState = (typeof REPAIR_STATES)[number];

/** One state for each item, in the order of the request. */
export const repairCheckResponseSchema = z.object({
  states: z.array(z.enum(REPAIR_STATES)),
});

export type RepairCheckResponse = z.infer<typeof repairCheckResponseSchema>;
