import { keyGuard } from "@alfred/contracts";
import type { StatusDotTone } from "~/components/ui/status-dot";
import {
  MCP_NO_RECONNECT_TEXT,
  MCP_RECONNECT_REPAIRS,
  type McpConnection,
} from "~/lib/integrations/mcp-connections";

/**
 * The alert of a ready connection whose current catalog dropped its read endpoint
 * (ADR-0130 decision 9). The main endpoint serves every tool, so each read asks for approval.
 */
const READ_ENDPOINT_FAULT_ALERT_TEXT = "Reads ask for approval";

/** The fields that decide what a connection shows. */
type McpConnectionStatusFields = Pick<
  McpConnection,
  "status" | "lastError" | "readEndpointFault" | "repair" | "refusedTools" | "requiredScopes"
>;

/** The alert text of a failed connection, by what repairs it (ADR-0100 amendment 2026-12-12). */
const FAILED_ALERT_TEXT = {
  reconnect: "Connection failed",
  none_by_user: MCP_NO_RECONNECT_TEXT,
} as const satisfies Record<McpConnection["repair"], string>;

/**
 * The alert of a ready connection. The scopes that wait for consent show here too: after an
 * abandoned consent the granted tools work, and the gap must stay visible (ADR-0093 amendment
 * 2026-12-24). The catalog activation writes the other facts, so no other error shows here. A dropped read endpoint (ADR-0130 decision 9) and refused tools (ADR-0095
 * amendment 2026-12-12) can hold at once, so one alert names both. The other tools work; the
 * diagnostic gives the fault and why each tool was left out.
 */
function readyAlert(connection: McpConnectionStatusFields): McpConnectionAlert | null {
  const { readEndpointFault, refusedTools, requiredScopes } = connection;
  const texts: string[] = [];
  const diagnostics: string[] = [];

  if (requiredScopes.length > 0) {
    texts.push("More permissions needed");
    diagnostics.push(`Missing: ${requiredScopes.join(", ")}`);
  }

  if (readEndpointFault !== null) {
    texts.push(READ_ENDPOINT_FAULT_ALERT_TEXT);
    diagnostics.push(readEndpointFault);
  }

  if (refusedTools.length > 0) {
    texts.push(`${refusedTools.length} ${refusedTools.length === 1 ? "tool" : "tools"} left out`);
    diagnostics.push(...refusedTools.map((tool) => tool.reason));
  }

  if (texts.length === 0) return null;

  return { text: texts.join(" · "), diagnostic: diagnostics.join("; ") };
}

/** The one-line amber alert. Present for `failed`, `connecting` after an error, and `ready` with missing scopes, a dropped read endpoint, or refused tools. */
export interface McpConnectionAlert {
  readonly text: string;
  /** The stored diagnostic, shown on hover and to screen readers. */
  readonly diagnostic: string | null;
}

/** What a connection that exists shows. A tile with no row writes its own copy. */
export interface McpConnectionPresentation {
  /** The full status line: the catalog status row and the start of the tile subtitle. */
  readonly statusText: string;
  /**
   * Non-null exactly when the tile shows the amber badge. The one-line alert
   * renders only when no action error (and, on the built-in card, no loading
   * state) takes the subtitle instead.
   */
  readonly alert: McpConnectionAlert | null;
}

export function mcpConnectionPresentation(
  connection: McpConnectionStatusFields,
): McpConnectionPresentation {
  const { lastError } = connection;

  switch (connection.status) {
    case "ready":
      return { statusText: "Connected", alert: readyAlert(connection) };
    case "auth_required":
      return {
        statusText: lastError ?? "Additional permissions require your consent.",
        alert: null,
      };
    case "connecting":
      return lastError === null
        ? { statusText: "Connecting…", alert: null }
        : {
            statusText: "Reconnecting…",
            alert: { text: "Reconnecting…", diagnostic: lastError },
          };
    case "disconnected":
      return { statusText: "Disconnected", alert: null };
    case "stale":
      return { statusText: "Refreshing the tool catalog…", alert: null };
    case "failed":
      return {
        statusText: lastError ?? "Connection failed",
        alert: { text: FAILED_ALERT_TEXT[connection.repair], diagnostic: lastError },
      };
    default:
      // The connection list arrives as an unparsed HTTP response, so a newer server value can reach this clause.
      return { statusText: "Unknown status", alert: null };
  }
}

/** The dot beside a connection's status line. */
export interface McpStatusDot {
  readonly tone: StatusDotTone;
  /** The state is changing, so the dot pings. */
  readonly ping: boolean;
}

/**
 * One dot for each status. `ready` has none: the brand icon has its check, and a settled tile
 * needs no signal. `failed` always has an alert, and the alert's badge replaces the dot.
 */
const MCP_STATUS_DOT = {
  ready: null,
  auth_required: { tone: "amber", ping: false },
  connecting: { tone: "amber", ping: true },
  disconnected: { tone: "muted", ping: false },
  stale: { tone: "purple", ping: true },
  failed: { tone: "red", ping: false },
} as const satisfies Record<McpConnection["status"], McpStatusDot | null>;

const isDottedStatus = keyGuard(MCP_STATUS_DOT);

export function mcpConnectionStatusDot(
  connection: Pick<McpConnection, "status">,
): McpStatusDot | null {
  // The connection list arrives as an unparsed HTTP response, so a newer server value can reach here.
  return isDottedStatus(connection.status) ? MCP_STATUS_DOT[connection.status] : null;
}

/**
 * Whether the tile's main button asks for consent: the row has no usable grant, or it works on a
 * grant that lacks scopes (ADR-0093 amendment 2026-12-24).
 */
export function mcpConnectionNeedsConsent(
  connection: Pick<McpConnection, "status" | "requiredScopes">,
): boolean {
  return (
    connection.status === "auth_required" ||
    (connection.status === "ready" && connection.requiredScopes.length > 0)
  );
}

/**
 * Whether the tile's main button asks for a repair. Every other status needs nothing
 * from the user, so its reconnect stays in the "..." menu. A failure that a reconnect cannot
 * repair has no main button either (ADR-0100 amendment 2026-12-12).
 */
export function mcpConnectionNeedsRepair(
  connection: Pick<McpConnection, "status" | "repair">,
): boolean {
  return (
    connection.status === "disconnected" ||
    (connection.status === "failed" && MCP_RECONNECT_REPAIRS[connection.repair])
  );
}

/** Status text plus the published tool count once a revision exists. */
export function mcpConnectionSubtitle(
  connection: McpConnectionStatusFields & Pick<McpConnection, "toolCount">,
): string {
  const status = mcpConnectionPresentation(connection).statusText;

  if (connection.status !== "ready" || connection.toolCount === null) return status;

  return `${status} · ${connection.toolCount} ${connection.toolCount === 1 ? "tool" : "tools"}`;
}

/** Status, tool count, and last successful connect (omitted until the first one). */
export function mcpConnectionHealthText(
  connection: McpConnectionStatusFields & Pick<McpConnection, "toolCount" | "lastConnectedAt">,
): string {
  const base = mcpConnectionSubtitle(connection);

  if (connection.lastConnectedAt === null) return base;

  return `${base} · Last connected ${connection.lastConnectedAt.toLocaleString()}`;
}
