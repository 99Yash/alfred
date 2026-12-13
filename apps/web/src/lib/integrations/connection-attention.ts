import {
  INTEGRATIONS,
  integrationConnectPath,
  mcpConnectionAuthorizePath,
  type McpConnectionAlert,
} from "@alfred/contracts";
import { repairTargetKey } from "@alfred/contracts/app-errors";
import { useMemo } from "react";
import { MCP_NO_RECONNECT_TEXT, MCP_RECONNECT_REPAIRS } from "~/lib/integrations/mcp-connections";
import { googleAccountRepairRoute, type RepairRoute } from "~/lib/integrations/repair-route";
import {
  useDeliveryAlerts,
  useGithubNeedsReconnect,
  useGoogleAccountRepairs,
  useMcpConnectionAlerts,
} from "~/lib/integrations/use-integration-status";

/**
 * One broken connection that needs the user's attention. `key` is unique across every source of
 * alerts. Most items have a repair; an item with no `action` only tells the user what broke.
 */
export interface ConnectionAttention {
  key: string;
  name: string;
  /** The fact that broke the connection. */
  detail: string | null;
  /**
   * Open `repairUrl(action.repair)` with `openAuthorizationTab`, on the click. Null when no click
   * here can repair it (ADR-0100 amendment 2026-12-12): the item shows its facts only.
   */
  action: { label: string; repair: RepairRoute } | null;
}

/**
 * Every connection that needs the user, from the integration-status read (ADR-0100 amendment
 * 2026-11-01). The sidebar shows the count and the integrations page lists the items. The order:
 * each Google account with a failed sign-in, the pre-App GitHub credential, stopped deliveries,
 * then MCP connections.
 *
 * A missing Google permission is not an item: the account details show it (ADR-0100 amendment
 * 2026-12-08).
 */
export function useConnectionAttention(): readonly ConnectionAttention[] {
  const googleRepairs = useGoogleAccountRepairs();
  const github = useGithubNeedsReconnect();
  const deliveryAlerts = useDeliveryAlerts();
  const mcpAlerts = useMcpConnectionAlerts();

  return useMemo(() => {
    const items: ConnectionAttention[] = [];

    // One item for each Google account with a failed sign-in, by its address (ADR-0138
    // amendment 2026-12-07). Its Reconnect also repairs the MCP connections that borrow it.
    const repairedByAccount = new Set<string>();

    for (const { target, reason, mcpConnectionIds } of googleRepairs) {
      if (reason !== "reauth") continue;

      for (const id of mcpConnectionIds) repairedByAccount.add(id);

      items.push({
        key: repairTargetKey(target),
        name: `Google (${target.address})`,
        detail: "Its sign-in no longer works.",
        action: { label: "Reconnect", repair: googleAccountRepairRoute(target) },
      });
    }

    if (github.needsReconnect) {
      items.push({
        key: "github:app",
        name: github.accountLabel ? `GitHub (@${github.accountLabel})` : "GitHub",
        detail: "Alfred moved to a GitHub App. Reauthorize to read pull requests and activity.",
        action: {
          label: "Reconnect",
          repair: { path: integrationConnectPath("github"), query: {} },
        },
      });
    }

    for (const alert of deliveryAlerts) {
      items.push({
        key: `integration:${alert.integration}`,
        name: INTEGRATIONS[alert.integration].displayName,
        detail: `Alfred stopped receiving activity. ${alert.reason}.`,
        action: {
          label: "Reconnect",
          repair: { path: integrationConnectPath(alert.integration), query: {} },
        },
      });
    }

    for (const alert of mcpAlerts) {
      if (repairedByAccount.has(alert.connectionId)) continue;
      items.push({
        key: `mcp:${alert.connectionId}`,
        name: alert.label,
        detail: mcpAlertDetail(alert),
        action: MCP_RECONNECT_REPAIRS[alert.repair]
          ? {
              label: "Reconnect",
              repair: { path: mcpConnectionAuthorizePath(alert.connectionId), query: {} },
            }
          : null,
      });
    }

    return items;
  }, [googleRepairs, github, deliveryAlerts, mcpAlerts]);
}

/**
 * The most useful fact for one MCP alert. The server sends facts, not a sentence: a dead saved
 * sign-in first, then the missing scopes, then the connection's own last error. A fault that a
 * reconnect cannot repair says so first.
 */
function mcpAlertDetail(alert: McpConnectionAlert): string | null {
  if (alert.credentialUnopenable) return "Its saved sign-in no longer opens.";

  if (!MCP_RECONNECT_REPAIRS[alert.repair]) {
    return alert.lastError === null
      ? `${MCP_NO_RECONNECT_TEXT}.`
      : `${MCP_NO_RECONNECT_TEXT}. ${alert.lastError}`;
  }

  if (alert.missingScopes.length > 0) {
    return `Missing permissions: ${alert.missingScopes.join(", ")}.`;
  }

  return alert.lastError;
}
