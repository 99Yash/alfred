/**
 * Broken connections as facts for a model (ADR-0100 amendment 2026-10-28, revised). The code
 * supplies what it knows; the model decides what to tell the user. The briefing composer and the
 * weekly alert email both read this, so the two surfaces reason from one set of facts.
 */

import { untrustedText } from "@alfred/ai";
import {
  assertNever,
  INTEGRATIONS,
  integrationConnectPath,
  isLiveProviderSlug,
  type BlockingGatherProvenance,
  type ChatConnectNudge,
  type IntegrationSlug,
  type LiveProviderSlug,
  mcpConnectionAuthorizePath,
  type DeliveryAlert,
  type McpConnectionAlert,
  type McpConnectionRepair,
} from "@alfred/contracts";
import {
  repairTargetKey,
  type CredentialRepair,
  type RepairTarget,
} from "@alfred/contracts/app-errors";
import { accountRepairRoute } from "@alfred/contracts/oauth-return";
import { sha256Canonical } from "@alfred/db/hash";
import type { BriefingBrokenConnections } from "./availability";

/**
 * One broken connection: a delivery alert, an MCP alert, or a briefing input that Alfred could not
 * read and the user can reconnect (ADR-0117 decision 2). Most have a repair route; an MCP fault
 * that a reconnect cannot fix has none ({@link brokenConnectionRepairPath}). A delivery alert carries
 * `input` when a briefing input of the same integration is also a block row, so the one row states
 * both facts.
 */
type ConnectionFact =
  | {
      kind: "delivery";
      key: string;
      name: string;
      alert: DeliveryAlert;
      input?: BlockingGatherProvenance | undefined;
    }
  | { kind: "mcp"; key: string; name: string; alert: McpConnectionAlert }
  | { kind: "input"; key: string; name: string; entry: BlockingGatherProvenance }
  | {
      /** A read of this composition failed and dispatch reported a repair (ADR-0138). */
      kind: "composed";
      key: string;
      name: string;
      integration: IntegrationSlug;
      reason: string;
    };

/** One button for a credential, with all affected inputs and all their needs. */
interface CredentialRow {
  kind: "credential";
  key: string;
  name: string;
  target: RepairTarget;
  facts: { fact: ConnectionFact; repair: CredentialRepair }[];
}

export type BrokenConnection = ConnectionFact | CredentialRow;

/**
 * A stable key per connection. An MCP connection keys by id, because two connections can share a
 * label. The composer echoes the key, so the send step can match its notice to the row.
 */
export function deliveryConnectionKey(alert: DeliveryAlert): string {
  return integrationConnectionKey(alert.integration);
}

/** One key per integration, so a delivery alert and an input row for it are one row. */
function integrationConnectionKey(integration: LiveProviderSlug): string {
  return `integration:${integration}`;
}

export function mcpConnectionKey(alert: McpConnectionAlert): string {
  return `mcp:${alert.connectionId}`;
}

/** Group only facts that name the same target. A source-wide failure keeps its own row. */
export function listBrokenConnections(
  broken: BriefingBrokenConnections,
  blockingInputs: readonly BlockingGatherProvenance[],
  foundRepairs: readonly ChatConnectNudge[] = [],
): BrokenConnection[] {
  const rows = new Map<string, BrokenConnection>();

  function add(fact: ConnectionFact, repair?: CredentialRepair): void {
    if (!repair) {
      const existing = rows.get(fact.key);

      if (!existing) rows.set(fact.key, fact);
      else if (existing.kind === "delivery" && fact.kind === "input") existing.input ??= fact.entry;

      return;
    }

    const { target } = repair;
    // The composer echoes this key. Keep provider account ids out of its instructions.
    const key = `repair:${sha256Canonical(repairTargetKey(target))}`;
    const existing = rows.get(key);

    if (existing?.kind === "credential") {
      existing.facts.push({ fact, repair });

      return;
    }

    rows.set(key, {
      kind: "credential",
      key,
      name: target.kind === "account" ? target.address : fact.name,
      target,
      facts: [{ fact, repair }],
    });
  }

  for (const alert of broken.integrations) {
    add(
      {
        kind: "delivery",
        key: deliveryConnectionKey(alert),
        name: INTEGRATIONS[alert.integration].displayName,
        alert,
      },
      alert.credentialRepair,
    );
  }

  for (const alert of broken.mcp) {
    add(
      { kind: "mcp", key: mcpConnectionKey(alert), name: alert.label, alert },
      alert.repair === "reconnect" ? alert.credentialRepair : undefined,
    );
  }

  for (const entry of blockingInputs) {
    const { recovery } = entry;

    add(
      {
        kind: "input",
        key: integrationConnectionKey(recovery.integration),
        name: INTEGRATIONS[recovery.integration].displayName,
        entry,
      },
      recovery.kind === "reconnect" ? recovery.repair : undefined,
    );
  }

  // A repair that a read of this composition reported (harness.md decision 30: the repair stays
  // on the briefing's row). A reconnect joins the row of its credential; a connect joins the
  // row of its integration when one is already there.
  for (const nudge of foundRepairs) {
    const repair = nudge.action === "reconnect" ? nudge.repair : undefined;
    const integration = nudge.integration;

    // A reconnect joins the row of its credential, whatever kind of integration the failure
    // named: the target carries the account or the MCP connection.
    if (repair) {
      add(
        {
          kind: "composed",
          key: `repair:${sha256Canonical(repairTargetKey(repair.target))}`,
          name: INTEGRATIONS[integration].displayName,
          integration,
          reason: "A read during this composition could not run for this connection.",
        },
        repair,
      );

      continue;
    }

    // A connect names no credential. Its row is the integration's row, so a delivery or input
    // row for the same integration keeps its one place.
    if (!isLiveProviderSlug(integration)) continue;

    add({
      kind: "composed",
      key: integrationConnectionKey(integration),
      name: INTEGRATIONS[integration].displayName,
      integration,
      reason: "A read during this composition could not run for this connection.",
    });
  }

  return [...rows.values()];
}

/**
 * Whether a reconnect can repair an MCP connection, for each repair (ADR-0100 amendment
 * 2026-12-12). A record, so a new repair value fails to compile until it decides.
 */
const MCP_REPAIR_RECONNECTS = {
  reconnect: true,
  none_by_user: false,
} as const satisfies Record<McpConnectionRepair, boolean>;

/** The repair fact for the model, by repair. True for every cause behind each value. */
const MCP_REPAIR_FACT = {
  reconnect: "reconnect (a new sign-in or a reopen can fix it)",
  none_by_user: "none by user (a reconnect cannot fix it)",
} as const satisfies Record<McpConnectionRepair, string>;

/**
 * The repair route, relative to the API origin. The banner uses the same routes. Null when no
 * route can repair it: an MCP fault that a reconnect cannot fix (ADR-0100 amendment 2026-12-12),
 * so no surface offers a reconnect that fails again.
 */
export function brokenConnectionRepairPath(connection: BrokenConnection): string | null {
  switch (connection.kind) {
    case "credential": {
      const { target } = connection;

      if (target.kind === "mcp_connection") return mcpConnectionAuthorizePath(target.connectionId);
      const route = accountRepairRoute(target);
      const query = new URLSearchParams(route.query);

      return query.size ? `${route.path}?${query.toString()}` : route.path;
    }

    case "delivery":
      return integrationConnectPath(connection.alert.integration);
    case "input":
      return integrationConnectPath(connection.entry.recovery.integration);
    // A connect names no credential. Its row is the integration's row, so a delivery or input
    // row for the same integration keeps its one place. A slug with no connect flow has no route.
    case "composed":
      return isLiveProviderSlug(connection.integration)
        ? integrationConnectPath(connection.integration)
        : null;
    case "mcp":
      return MCP_REPAIR_RECONNECTS[connection.alert.repair]
        ? mcpConnectionAuthorizePath(connection.alert.connectionId)
        : null;
    default:
      return assertNever(connection, "broken connection kind");
  }
}

/** Whether any route can repair it. Every surface asks this, so they cannot disagree. */
export function brokenConnectionHasRepair(connection: BrokenConnection): boolean {
  return brokenConnectionRepairPath(connection) !== null;
}

/**
 * How to talk about a broken connection. Principles, not wording: the model writes the words.
 * Static, so it caches.
 */
export const BROKEN_CONNECTION_GUIDANCE = [
  "You are Alfred, the user's personal assistant, telling them about one of your connections that stopped working. Say `I`, never `Alfred`.",
  "From the facts, work out the likely cause, what it costs the user in concrete terms (what you can no longer see, check, or do for them with that service), and what the fix takes. Lead with the cost, keep it short, and skip pleasantries such as `please`.",
  "Reason from the facts, and do not add facts that are not listed:",
  "- `delivery` means updates stopped arriving live. On its own, it does not prove that direct reads fail. When the same entry names a briefing input, or another fact you were given says that you could not read the same source, that read failed too: say so. Otherwise, do not say that you see nothing from that source.",
  "- `mcp` means your tool calls through that connection fail until the user repairs it.",
  "- `input` means you could not read that source for this briefing. The reason says why.",
  "- Missing scopes mean that the grant is narrower than the tools need. Say what the missing access covers in plain words; name a scope only when it helps the user choose the right box on the consent screen.",
  "- A saved sign-in that does not open means you lost the key on your side. The user's account is fine, and one new sign-in fixes it.",
  "- A last error is the connection's own record. Explain in plain words what it tells you; do not quote it.",
  "- `repair: none by user` means a reconnect cannot fix it. Either the server's answer fails a check on your side, or the server refuses requests because it got too many. The cause can be on your side or on the server's side; the last error tells which, when it can. You retry on your own, so a fix on the server's side heals without the user. Do not ask the user to reconnect or sign in.",
  "Do not write a URL, a button, or a sign-off, and do not mention the link or the email. When a repair link exists, it appears after your words.",
].join("\n");

/**
 * The facts for one connection, as lines a model reads: the briefing seed and the alert email
 * prompt. The MCP server writes the last error and can demand scopes, so each is in its untrusted
 * element (docs/theory/untrusted-text.md), with its newlines kept. Code or the owner writes the
 * other facts: the name is a catalog label or the label that the owner typed, and each reason is a
 * code sentence.
 */
export function describeBrokenConnection(connection: BrokenConnection): string {
  const key = `- key: ${connection.key}`;

  if (connection.kind !== "credential") return `${key}\n${describeFact(connection)}`;

  const facts = connection.facts.map(({ fact, repair }) => {
    const need =
      repair.need.kind === "reauth"
        ? "new sign-in"
        : repair.need.kind === "delivery"
          ? "a working delivery of its events"
          : untrustedText(
              { source: "integration", field: "scope_rules" },
              JSON.stringify(repair.need.rules),
            );

    return `${describeFact(fact)}\n  needs: ${need}`;
  });

  const account =
    connection.target.kind === "account"
      ? [
          `  account: ${untrustedText({ source: "integration", field: "address" }, connection.target.address)}`,
        ]
      : [];

  return [key, ...account, ...facts].join("\n");
}

function describeFact(connection: ConnectionFact): string {
  const lines = [`  name: ${connection.name}`];

  if (connection.kind === "composed") {
    lines.push(
      `  kind: composed (a read during this composition failed)`,
      `  reason: ${connection.reason}`,
    );

    return lines.join("\n");
  }

  if (connection.kind === "delivery") {
    lines.push(
      `  kind: delivery (the integration sends Alfred live activity events)`,
      `  health check: ${connection.alert.reason}`,
    );

    if (connection.input) {
      lines.push(
        `  briefing input: ${connection.input.input} (Alfred could not read it)`,
        `  reason: ${connection.input.reason}`,
      );
    }

    return lines.join("\n");
  }

  if (connection.kind === "input") {
    lines.push(
      `  kind: input (a source this briefing reads; Alfred could not read it)`,
      `  briefing input: ${connection.entry.input}`,
      `  reason: ${connection.entry.reason}`,
    );

    return lines.join("\n");
  }

  const { alert } = connection;

  lines.push(
    `  kind: mcp (an MCP server that Alfred calls tools on)`,
    `  status: ${alert.status}`,
    `  saved sign-in opens with Alfred's current key: ${alert.credentialUnopenable ? "no" : "yes"}`,
    `  missing scopes: ${alert.missingScopes.length > 0 ? untrustedText({ source: "mcp", field: "missing_scopes" }, alert.missingScopes.join(", ")) : "none"}`,
    `  last error: ${alert.lastError === null ? "none recorded" : untrustedText({ source: "mcp", field: "last_error" }, alert.lastError)}`,
    `  last connected: ${alert.lastConnectedAt ?? "never"}`,
    `  repair: ${MCP_REPAIR_FACT[alert.repair]}`,
  );

  return lines.join("\n");
}
