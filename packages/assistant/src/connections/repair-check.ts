/**
 * The credential owner's answer to "is this repair done?" (ADR-0138 amendment 2026-12-07,
 * decision 1). The chat asks it for each offer. One decision here replaces the rules that the
 * browser built from the status reads, so a failed read keeps the repair visible (`unknown`)
 * instead of reading as healthy.
 *
 * A leaf like `./availability`: it reads the MCP rows itself and never reaches `./mcp/client` or
 * `./mcp/oauth`.
 */

import {
  assertNever,
  credentialProviderOf,
  credentialSatisfies,
  holdsScopes,
  INTEGRATIONS,
  isLiveProviderSlug,
  type CredentialProofRow,
  type IntegrationSlug,
  type McpConnectionAlert,
} from "@alfred/contracts";
import type {
  RepairCheckItem,
  RepairNeed,
  RepairState,
  RepairTarget,
} from "@alfred/contracts/app-errors";
import { db } from "@alfred/db";
import { mcpConnections } from "@alfred/db/schemas";
import { logger } from "@alfred/logging";
import { and, eq, inArray } from "drizzle-orm";
import { loadCredentialRowsByProvider } from "./availability";
import { readEventSourceHealth, type EventSourceHealthMap } from "./event-source-health";
import { readMcpConnectionAlerts } from "./mcp/connection-alerts";

type CredentialRows = Awaited<ReturnType<typeof loadCredentialRowsByProvider>>;

interface McpRow {
  id: string;
  status: string;
  grantedScopes: readonly string[];
}

/** The reads that a check makes. A test passes its own, so it needs no database. */
interface RepairReads {
  credentialRows(userId: string): Promise<CredentialRows>;
  mcpRows(userId: string, connectionIds: readonly string[]): Promise<McpRow[]>;
  mcpAlerts(userId: string): Promise<readonly McpConnectionAlert[]>;
  /**
   * The health of each event source, for a `delivery` need. `unknown` on a read fault: a failed
   * read never reads as healthy.
   */
  deliveryHealth(userId: string, rows: CredentialRows): Promise<EventSourceHealthMap | "unknown">;
}

const REPAIR_READS: RepairReads = {
  credentialRows: loadCredentialRowsByProvider,
  mcpRows: readMcpRows,
  mcpAlerts: readMcpConnectionAlerts,
  deliveryHealth: (userId, rows) =>
    readEventSourceHealth(userId, rows, new Date()).catch((err: unknown) => {
      logger.warn({ err, userId }, "[repair-check] delivery health read failed");

      return "unknown" as const;
    }),
};

/** One state for each item, in the order of `items`. */
export async function checkRepairs(
  userId: string,
  items: readonly RepairCheckItem[],
  reads: RepairReads = REPAIR_READS,
): Promise<RepairState[]> {
  const connectionIds = items.flatMap((item) =>
    item.action === "reconnect" && item.target.kind === "mcp_connection"
      ? [item.target.connectionId]
      : [],
  );

  // A credential read that fails fails the request; the web shows that as `unknown` for each offer.
  const needsDelivery = items.some(
    (item) => item.action === "reconnect" && item.needs.some((need) => need.kind === "delivery"),
  );

  const [rows, mcp] = await Promise.all([
    reads.credentialRows(userId),
    connectionIds.length === 0 ? undefined : readMcpFacts(userId, connectionIds, reads),
  ]);

  const health = needsDelivery ? await reads.deliveryHealth(userId, rows) : undefined;

  return items.map((item) => {
    switch (item.action) {
      case "connect":
        return connectState(rows, item.integrations);
      case "reconnect":
        return reconnectState(rows, mcp, item.integrations, item.target, item.needs, health);
      default:
        return assertNever(item, "repair check item");
    }
  });
}

/** A connect is done when each integration has a row that satisfies its connected rule. */
function connectState(rows: CredentialRows, integrations: readonly IntegrationSlug[]): RepairState {
  const done = integrations.every((slug) => {
    // A slug with no credential row (`mcp`, `system`) has no connect flow to finish.
    if (!isLiveProviderSlug(slug)) return true;
    const spec = INTEGRATIONS[slug].credential;

    return (rows.get(credentialProviderOf(slug)) ?? []).some((row) =>
      credentialSatisfies(spec, row),
    );
  });

  return done ? "usable" : "needs_repair";
}

function reconnectState(
  rows: CredentialRows,
  mcp: McpFacts | undefined,
  integrations: readonly IntegrationSlug[],
  target: RepairTarget,
  needs: readonly RepairNeed[],
  health: EventSourceHealthMap | "unknown" | undefined,
): RepairState {
  switch (target.kind) {
    case "account": {
      const row = rows.get(target.provider)?.find((each) => each.accountId === target.accountId);

      // A removed account is still repaired by its reconnect: the consent adds it back.
      if (row === undefined) return "needs_repair";

      if (!accountServes(row, integrations) || !holdsNeeds(row.scopes, needs))
        return "needs_repair";

      // A `delivery` need is not a fact of the credential: only healthy delivery repairs it. A
      // failed health read keeps the offer (`unknown`), never healthy.
      return deliveryNeedsState(needs, target, rows, health);
    }

    case "mcp_connection": {
      if (mcp === undefined || mcp.alerts === "unknown") return "unknown";
      const row = mcp.rows.get(target.connectionId);

      // Removed or disconnected by the user: nothing is left to repair.
      if (row === undefined || row.status === "disconnected") return "gone";

      const alerted = mcp.alerts.some((alert) => alert.connectionId === target.connectionId);

      return !alerted && row.status === "ready" && holdsNeeds(row.grantedScopes, needs)
        ? "usable"
        : "needs_repair";
    }

    default:
      return assertNever(target, "repair target");
  }
}

/** Whether each `delivery` need of a reconnect is repaired. One entry for each source. */
function deliveryNeedsState(
  needs: readonly RepairNeed[],
  target: RepairTarget & { kind: "account" },
  rows: CredentialRows,
  health: EventSourceHealthMap | "unknown" | undefined,
): RepairState {
  const deliveryNeeds = needs.flatMap((need) => (need.kind === "delivery" ? [need] : []));

  if (deliveryNeeds.length === 0) return "usable";

  if (health === undefined || health === "unknown") return "unknown";

  return deliveryNeeds.every((need) => {
    const entry = health[need.source];

    if (entry.grain === "account") {
      const row = rows
        .get(entry.accounts.provider)
        ?.find((each) => each.accountId === target.accountId);

      return row === undefined ? false : entry.healthOf(row).healthy;
    }

    return entry.health.healthy;
  })
    ? "usable"
    : "needs_repair";
}

/** The row is active and satisfies the connected rule of each integration that it serves. */
function accountServes(row: CredentialProofRow, integrations: readonly IntegrationSlug[]): boolean {
  if (row.status !== "active") return false;

  return integrations.every(
    (slug) => !isLiveProviderSlug(slug) || credentialSatisfies(INTEGRATIONS[slug].credential, row),
  );
}

/** A `reauth` holds once the row is usable; each scope rule must hold on the grant. */
function holdsNeeds(granted: Iterable<string>, needs: readonly RepairNeed[]): boolean {
  const held = [...granted];

  return needs.every((need) =>
    need.kind === "reauth" || need.kind === "delivery"
      ? true
      : need.rules.every((rule) => holdsScopes(held, rule)),
  );
}

interface McpFacts {
  rows: Map<string, McpRow>;
  /** `unknown` when the alert read failed: an empty list would read as healthy. */
  alerts: readonly McpConnectionAlert[] | "unknown";
}

async function readMcpFacts(
  userId: string,
  connectionIds: readonly string[],
  reads: RepairReads,
): Promise<McpFacts> {
  const [rows, alerts] = await Promise.all([
    reads.mcpRows(userId, connectionIds),
    reads.mcpAlerts(userId).catch((err: unknown) => {
      logger.error(
        { err, event: "repair_check_mcp_alerts_failed", userId },
        "MCP alert read failed",
      );

      return "unknown" as const;
    }),
  ]);

  return { rows: new Map(rows.map((row) => [row.id, row])), alerts };
}

function readMcpRows(userId: string, connectionIds: readonly string[]): Promise<McpRow[]> {
  return db()
    .select({
      id: mcpConnections.id,
      status: mcpConnections.status,
      grantedScopes: mcpConnections.grantedScopes,
    })
    .from(mcpConnections)
    .where(and(eq(mcpConnections.userId, userId), inArray(mcpConnections.id, [...connectionIds])));
}
