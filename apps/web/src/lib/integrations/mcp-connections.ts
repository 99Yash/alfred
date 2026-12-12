import { enumGuard, mcpConnectionRepairValues, type McpConnectionRepair } from "@alfred/contracts";
import { useQuery } from "@tanstack/react-query";
import { client, type EdenData } from "~/lib/eden";
import { domainOf } from "~/lib/favicon";

/** MCP connection list key. Each mutating component invalidates it itself; no refresh callback is passed down. */
export const MCP_CONNECTIONS_QUERY_KEY = ["integrations", "mcp", "connections"] as const;

type McpConnectionsResponse = EdenData<typeof client.api.integrations.mcp.connections.get>;

/** Derived from the route, so a new server field reaches every reader. */
export type McpConnection = McpConnectionsResponse["connections"][number];

/**
 * Whether a reconnect can repair a failed MCP connection, for each repair (ADR-0100 amendment
 * 2026-12-12). Every surface reads this record, so a new repair value fails to compile until each
 * one decides.
 */
export const MCP_RECONNECT_REPAIRS = {
  reconnect: true,
  none_by_user: false,
} as const satisfies Record<McpConnectionRepair, boolean>;

/**
 * The fact for a failed connection with no reconnect. It is true for every cause: a fault in
 * Alfred's client or in the server's tool list. A fix on the server heals on the next retry.
 */
export const MCP_NO_RECONNECT_TEXT = "A reconnect can't fix this";

const isMcpConnectionRepair = enumGuard(mcpConnectionRepairValues);

/** The favicon host for a user-added server. `mcp.linear.app` has no icon of its own; the vendor site does. */
export function mcpConnectionFaviconDomain(
  connection: Pick<McpConnection, "endpointOrigin">,
): string {
  return domainOf(connection.endpointOrigin).replace(/^mcp\./, "");
}

/**
 * The owner's MCP connections. The integrations page and chat share this read.
 * `enabled: false` makes no request, so a surface can wait until it has a connection to name.
 */
export function useMcpConnections({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<ReadonlyArray<McpConnection>>({
    queryKey: MCP_CONNECTIONS_QUERY_KEY,
    queryFn: async () => {
      const response = await client.api.integrations.mcp.connections.get();

      // oxlint-disable-next-line typescript/no-unnecessary-condition -- Eden treaty `data` is the server's JSON typed by its route, not parsed here; an empty body or a skewed deploy can leave it null.
      if (response.error || !response.data) {
        throw new Error("Could not load MCP connections");
      }

      // A server from before ADR-0130 decision 9 omits `readEndpointFault`. Read the gap as "no
      // fault", or each ready tile warns that its reads ask. A server from before 2026-12-12
      // omits `repair` and `refusedTools`: read the repair that it offered, and no refusals. A
      // newer server can send a repair that this bundle does not know: read it as `reconnect`.
      return response.data.connections.map((connection) => ({
        ...connection,
        readEndpointFault: connection.readEndpointFault ?? null,
        repair: isMcpConnectionRepair(connection.repair) ? connection.repair : "reconnect",
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- Eden types the new server; an older server in a deploy overlap omits the list, and an absent list would crash `refusedTools.length` in the tile.
        refusedTools: connection.refusedTools ?? [],
      }));
    },
    enabled,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });
}
