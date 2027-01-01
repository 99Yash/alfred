/**
 * Keep the Google Workspace MCP connections in step with the Google credential (ADR-0126).
 * The Google connect flow is the only consent. These connections follow it.
 */

import { getGoogleMcpAccessToken } from "@alfred/integrations/google";
import { logger } from "@alfred/logging";
import {
  builtInBorrowsGoogleCredential,
  builtInEndpointHref,
  GOOGLE_WORKSPACE_BUILT_INS,
  type BuiltInProvider,
} from "./built-ins";
import {
  ensureBuiltInConnection,
  listGoogleUsersWithoutConnections,
  listOwnedConnections,
} from "./persistence";
import { getMcpConnectionManager } from "./runtime";

/**
 * With a usable Google credential, create each Google Workspace connection and connect it, so
 * its catalog publishes. Without one, disconnect each existing connection, so the model sees no
 * Google MCP tools. Each server settles alone, and a failure stays on its row.
 * `no_credential` tells a caller to send the user to the Google connect flow.
 */
export async function syncGoogleWorkspaceConnections(
  userId: string,
): Promise<"synced" | "no_credential"> {
  if ((await getGoogleMcpAccessToken(userId)) === null) {
    const manager = getMcpConnectionManager();
    const owned = await listOwnedConnections(userId);

    await Promise.allSettled(
      owned
        .filter((connection) => builtInBorrowsGoogleCredential(connection.server.endpointUrl))
        .map((connection) => manager.disconnect(connection.id, userId)),
    );

    return "no_credential";
  }

  await connectWorkspaceServers(userId, GOOGLE_WORKSPACE_BUILT_INS);

  return "synced";
}

/**
 * Create and connect the Google Workspace connections that do not exist yet, for each user with a
 * usable Google credential. A credential from before a server was added (the first were added on
 * 2026-11-13) has none until its next sign-in, so no run could read live Gmail. It touches only a missing
 * row: a row that the user disconnected, or that failed, stays as it is, so nothing repeats after
 * the one try. The token read comes first, so a failed refresh creates no row and the next pass
 * can try.
 */
export async function createMissingGoogleWorkspaceConnections(signal: AbortSignal): Promise<void> {
  const endpoints = GOOGLE_WORKSPACE_BUILT_INS.map(builtInEndpointHref);

  for (const userId of await listGoogleUsersWithoutConnections(endpoints)) {
    if (signal.aborted) return;

    try {
      if ((await getGoogleMcpAccessToken(userId)) === null) continue;
      const owned = new Set((await listOwnedConnections(userId)).map((c) => c.server.endpointUrl));

      await connectWorkspaceServers(
        userId,
        GOOGLE_WORKSPACE_BUILT_INS.filter((provider) => !owned.has(builtInEndpointHref(provider))),
      );
    } catch (err) {
      logger.warn({ err, userId }, "[mcp.google] could not create the missing connections");
    }
  }
}

/** Ensure and open each server. Each one settles alone, and a failure stays on its row. */
async function connectWorkspaceServers(
  userId: string,
  providers: readonly BuiltInProvider[],
): Promise<void> {
  const manager = getMcpConnectionManager();

  const results = await Promise.allSettled(
    providers.map(async (provider) => {
      const connection = await ensureBuiltInConnection(userId, provider);

      return { provider, outcome: await manager.reconnect(connection.id, userId) };
    }),
  );

  for (const result of results) {
    if (result.status === "rejected") {
      logger.warn({ err: result.reason }, "[mcp.google] could not connect a Google MCP server");
    } else if (result.value.outcome.outcome !== "connected") {
      logger.warn(
        { provider: result.value.provider, outcome: result.value.outcome },
        "[mcp.google] a Google MCP server did not connect",
      );
    }
  }
}
