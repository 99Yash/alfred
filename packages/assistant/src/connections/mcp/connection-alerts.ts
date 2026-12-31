/**
 * MCP connections the user must repair (ADR-0100 amendment 2026-10-28, item 4). The banner, the
 * weekly sweep, and the briefing block read this beside the delivery-alert rule.
 *
 * A leaf on purpose: the connections barrel reaches it through `availability.ts`, and
 * `check:architecture` refuses a barrel that reaches `./client` or `./oauth`. So it reads the rows
 * itself and shares only the sealed-field list and the vault test with the OAuth provider.
 */

import {
  MCP_ALERT_ERROR_MAX,
  sanitizeErrorMessage,
  type McpConnectionAlert,
  type McpConnectionStatus,
} from "@alfred/contracts";
import { db } from "@alfred/db";
import {
  credentialBinding,
  credentialVault,
  MCP_OAUTH_SECRET_FIELDS,
  opensWithKeyRing,
} from "@alfred/db/credential-vault";
import { mcpConnections, mcpOauthCredentials, mcpServers } from "@alfred/db/schemas";
import { and, asc, eq, ne } from "drizzle-orm";
import { builtInBorrowsGoogleCredential } from "./built-ins";
import { mcpConsentAsk } from "./consent";
import { mcpConnectionRepair } from "./errors";

/**
 * One alert per connection the user must repair, oldest first. Alertable: `auth_required`,
 * `failed`, or a sealed secret that does not open with the key ring at its row, even on a
 * `ready` row, because only a call finds that otherwise. `disconnected` is the user's own choice and stays
 * silent, like a deleted credential row.
 *
 * The alert carries facts, not a sentence: a model writes the words from them. The key test is
 * local: no network call, and no write. Any other vault fault throws.
 */
export async function readMcpConnectionAlerts(userId: string): Promise<McpConnectionAlert[]> {
  return (await readMcpConnectionAlertFacts(userId)).map(({ alert }) => alert);
}

/**
 * An alert and whether its connection borrows the Google credential (ADR-0126). Such a
 * connection holds no grant, so only a repair of the borrowed Google account can repair it.
 */
export interface McpConnectionAlertFact {
  alert: McpConnectionAlert;
  borrowsGoogleCredential: boolean;
}

/** {@link readMcpConnectionAlerts}, with the borrow fact of each alert. */
export async function readMcpConnectionAlertFacts(
  userId: string,
): Promise<McpConnectionAlertFact[]> {
  const rows = await db()
    .select({
      connectionId: mcpConnections.id,
      label: mcpConnections.label,
      status: mcpConnections.status,
      authServerIdentity: mcpConnections.authServerIdentity,
      grantedScopes: mcpConnections.grantedScopes,
      requiredScopes: mcpConnections.requiredScopes,
      lastError: mcpConnections.lastError,
      lastErrorCode: mcpConnections.lastErrorCode,
      lastConnectedAt: mcpConnections.lastConnectedAt,
      endpointUrl: mcpServers.endpointUrl,
      credentialId: mcpOauthCredentials.id,
      clientSecret: mcpOauthCredentials.clientSecret,
      accessToken: mcpOauthCredentials.accessToken,
      refreshToken: mcpOauthCredentials.refreshToken,
      idToken: mcpOauthCredentials.idToken,
      endedAtLimitDays: mcpOauthCredentials.endedAtLimitDays,
    })
    .from(mcpConnections)
    .innerJoin(
      mcpServers,
      and(eq(mcpServers.id, mcpConnections.serverId), eq(mcpServers.userId, mcpConnections.userId)),
    )
    // The provider's own join (`readForConnection` in `./oauth`), so both reads see one row.
    .leftJoin(
      mcpOauthCredentials,
      and(
        eq(mcpOauthCredentials.id, mcpConnections.credentialId),
        eq(mcpOauthCredentials.connectionId, mcpConnections.id),
        eq(mcpOauthCredentials.userId, mcpConnections.userId),
      ),
    )
    .where(and(eq(mcpConnections.userId, userId), ne(mcpConnections.status, "disconnected")))
    .orderBy(asc(mcpConnections.createdAt));

  const vault = credentialVault();

  return rows.flatMap((row): McpConnectionAlertFact[] => {
    const { credentialId } = row;

    // The join holds only the owner's credential row, so `userId` is that row's owner too.
    const credentialUnopenable =
      credentialId !== null &&
      !MCP_OAUTH_SECRET_FIELDS.every((field) =>
        opensWithKeyRing(
          vault,
          row[field],
          credentialBinding(mcpOauthCredentials[field], { id: credentialId, userId }),
        ),
      );

    const alertable =
      row.status === "auth_required" || row.status === "failed" || credentialUnopenable;

    if (!alertable) return [];

    return [
      {
        alert: {
          connectionId: row.connectionId,
          label: row.label,
          status: row.status,
          credentialUnopenable,
          missingScopes: missingScopes(row),
          lastError: alertError(row),
          lastConnectedAt: row.lastConnectedAt?.toISOString() ?? null,
          repair: mcpConnectionRepair({ ...row, credentialUnopenable }),
        },
        borrowsGoogleCredential: builtInBorrowsGoogleCredential(row.endpointUrl),
      },
    ];
  });
}

/**
 * The stored last error, or the proven reason when the server ended the sign-in at its own limit.
 * Each write of `auth_required` stores one general text, so the reason is read here for all of them.
 */
function alertError(row: {
  status: McpConnectionStatus;
  lastError: string | null;
  endedAtLimitDays: number | null;
}): string | null {
  if (row.status === "auth_required" && row.endedAtLimitDays !== null) {
    return `This server ends every sign-in after ${row.endedAtLimitDays} days, and yours reached that limit. Reconnect to start another ${row.endedAtLimitDays} days.`;
  }

  return row.lastError === null ? null : sanitizeErrorMessage(row.lastError, MCP_ALERT_ERROR_MAX);
}

/**
 * The scopes a new consent would ask for that the grant lacks. Only an OAuth server has scopes;
 * an unauthenticated or API-key server reads as none.
 */
function missingScopes(row: {
  authServerIdentity: string | null;
  grantedScopes: string[];
  requiredScopes: string[];
  endpointUrl: string;
}): string[] {
  if (row.authServerIdentity === null) return [];

  const ask = mcpConsentAsk(
    {
      grantedScopes: row.grantedScopes,
      requiredScopes: row.requiredScopes,
      server: { endpointUrl: row.endpointUrl },
    },
    { forced: false },
  );

  return ask.scopes.filter((scope) => !row.grantedScopes.includes(scope));
}
