/**
 * The repair of an MCP call that needs the user's consent (ADR-0138 amendment 2026-12-07,
 * decision 1). The target is the credential that failed, and the need is what the server asked
 * for.
 */

import {
  accountRepair,
  type CredentialRepair,
  type RepairNeed,
} from "@alfred/contracts/app-errors";
import { getGoogleMcpAccount } from "@alfred/integrations/google";
import { builtInBorrowsGoogleCredential } from "./built-ins";
import { McpClientError } from "./errors";
import { readOwnedConnection } from "./persistence";

/**
 * - The need: the scopes of an `insufficient_scope` challenge, or else a new sign-in.
 * - The target: a Google Workspace connection holds no grant. It borrows the Google row that
 *   `getGoogleMcpAccount` names, so the repair names that account, and the Google consent binds
 *   it. Any other connection is its own target.
 */
export async function mcpReauthRepair(
  userId: string,
  connectionId: string,
  error: unknown,
): Promise<CredentialRepair> {
  const scopes =
    error instanceof McpClientError && error.code === "insufficient_scope"
      ? (error.requiredScopes ?? [])
      : [];

  const need: RepairNeed =
    scopes.length > 0 ? { kind: "scopes", rules: [{ allOf: [...scopes] }] } : { kind: "reauth" };

  const connection = await readOwnedConnection(connectionId, userId);

  if (connection && builtInBorrowsGoogleCredential(connection.server.endpointUrl)) {
    const account = await getGoogleMcpAccount(userId);

    if (account) return accountRepair({ provider: "google", ...account }, need);
  }

  return { target: { kind: "mcp_connection", connectionId }, need };
}
