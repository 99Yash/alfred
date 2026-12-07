/**
 * The exact thing that a reconnect repairs, and what it needs (ADR-0138 amendment 2026-12-07,
 * decision 1). The slug of a failure names what the user sees. The target names the credential
 * that failed, so a second account or another permission of the same integration cannot hide the
 * offer, and the check "is it usable again" reads that one credential.
 */
import { z } from "zod";
import { CREDENTIAL_PROVIDERS } from "../integrations";

/**
 * - `account`: one credential row, named by its address. `address` is the row's label (an email
 *   for Google), or its account id when the provider gave no label.
 * - `mcp_connection`: one `mcp_connections` row.
 */
export const repairTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("account"),
    provider: z.enum(CREDENTIAL_PROVIDERS),
    accountId: z.string().min(1),
    address: z.string().min(1),
  }),
  z.object({ kind: z.literal("mcp_connection"), connectionId: z.string().min(1) }),
]);

export type RepairTarget = z.infer<typeof repairTargetSchema>;

/** `reauth`: the sign-in is dead. `scopes`: the sign-in works, but the grant lacks these scopes. */
export const repairNeedSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("reauth") }),
  z.object({ kind: z.literal("scopes"), scopes: z.array(z.string().min(1)).min(1) }),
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

/** The repair of a credential row that failed. */
export function accountRepair(
  row: {
    provider: (typeof CREDENTIAL_PROVIDERS)[number];
    accountId: string;
    accountLabel: string | null;
  },
  need: RepairNeed,
): CredentialRepair {
  const label = row.accountLabel?.trim();

  return {
    target: {
      kind: "account",
      provider: row.provider,
      accountId: row.accountId,
      address: label ? label : row.accountId,
    },
    need,
  };
}
