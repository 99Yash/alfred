import {
  assertNever,
  connectNudgeKey,
  integrationConnectPath,
  integrationRoutePrefix,
  isCatalogSlug,
  isLiveProviderSlug,
  mcpConnectionAuthorizePath,
  mergeConnectNudges,
  type ChatConnectNudge,
  type IntegrationSlug,
  type IntegrationStatus,
} from "@alfred/contracts";
import { OAUTH_LOGIN_HINT_PARAM } from "@alfred/contracts/oauth-return";
import type { SyncedChatToolCall } from "@alfred/sync";
import { resolveToolCall, type ResolvedToolCall } from "~/lib/chat/resolved-tool-call";
import { integrationPage, type IntegrationPage } from "~/lib/integrations/integrations";
import { mcpConnectionFaviconDomain, type McpConnection } from "~/lib/integrations/mcp-connections";

// Connection-health bounce, client side (#378 item 3): turn the server's repair payloads into chat views.

/** A brand mark for a catalog integration, or the favicon of a user-added MCP server. */
export type ConnectNudgeIcon =
  | { kind: "brand"; brand: IntegrationPage["brand"] }
  | { kind: "favicon"; domain: string };

/** The repair route on the API origin. The rows add the return path when the user clicks. */
export interface ConnectNudgeRepair {
  path: string;
  query: Readonly<Record<string, string>>;
}

/** One repair offer, resolved against the integration catalog. */
export interface ConnectNudgeView {
  /** `connectNudgeKey`: one offer for each target, even after several bounces. */
  key: string;
  integration: IntegrationSlug;
  action: ChatConnectNudge["action"];
  name: string;
  icon: ConnectNudgeIcon;
  /** "Contacts on you@example.com needs to be reconnected." */
  line: string;
  /** "Reconnect Contacts" */
  cta: string;
  repair: ConnectNudgeRepair;
}

/**
 * The reads that prove a target usable again. `mcpConnections` is `undefined` while it loads, or
 * when no offer names an MCP connection.
 */
export interface RepairProof {
  status: Pick<IntegrationStatus, "integrations" | "providers" | "mcpAlerts">;
  mcpConnections:
    | ReadonlyArray<Pick<McpConnection, "id" | "label" | "status" | "endpointOrigin">>
    | undefined;
}

type ReconnectNudge = Extract<ChatConnectNudge, { action: "reconnect" }>;

export interface PersistedToolCallSplit {
  cards: ResolvedToolCall[];
  nudges: ChatConnectNudge[];
}

/**
 * Split a persisted turn into cards and repair offers, deduped like the live stream:
 * one offer for each target, first-appearance order, last offer wins. A bounce must never draw
 * as a failed step. A call that ran and failed keeps its card beside its offer, as it streamed live.
 */
export function splitPersistedToolCalls(
  toolCalls: readonly SyncedChatToolCall[],
): PersistedToolCallSplit {
  const cards: ResolvedToolCall[] = [];
  const offers = new Map<string, ChatConnectNudge>();

  for (const call of toolCalls) {
    // A row from before the field has none. An offer that no longer parses is dropped.
    const nudges = call.connectNudges ?? [];
    mergeConnectNudges(offers, nudges);

    if (nudges.length > 0 && call.nonExecution === true) continue;
    cards.push(resolveToolCall(call));
  }

  return { cards, nudges: [...offers.values()] };
}

/**
 * Resolve offers into views. `proof` is `undefined` while loading, so no stale offer flashes.
 * No view for a target that is usable again, or for an integration with no connect flow.
 */
export function presentConnectNudges(
  nudges: readonly ChatConnectNudge[],
  proof: RepairProof | undefined,
): ConnectNudgeView[] {
  if (proof === undefined) return [];
  const views: ConnectNudgeView[] = [];

  for (const nudge of nudges) {
    const view =
      nudge.action === "connect" ? connectView(nudge, proof) : reconnectView(nudge, proof);

    if (view) views.push(view);
  }

  return views;
}

function connectView(
  nudge: Extract<ChatConnectNudge, { action: "connect" }>,
  proof: RepairProof,
): ConnectNudgeView | null {
  const slug = nudge.integration;

  if (!isLiveProviderSlug(slug)) return null;

  if (proof.status.integrations[slug].health === "active") return null;
  const { name, brand } = integrationPage(slug);

  return {
    key: connectNudgeKey(nudge),
    integration: slug,
    action: "connect",
    name,
    icon: { kind: "brand", brand },
    line: `${name} isn't connected.`,
    cta: `Connect ${name}`,
    // The full grant (ADR-0044), as every other connect door.
    repair: { path: integrationConnectPath(slug), query: {} },
  };
}

function reconnectView(nudge: ReconnectNudge, proof: RepairProof): ConnectNudgeView | null {
  const { target, need } = nudge.repair;
  const slug = nudge.integration;
  const key = connectNudgeKey(nudge);

  switch (target.kind) {
    case "account": {
      if (!isCatalogSlug(slug)) return null;

      // The status lists only `active` rows. `missing` names each slug whose scopes the row lacks.
      const usable = proof.status.providers[target.provider]?.some(
        (row) => row.accountId === target.accountId && !row.missing.some((m) => m === slug),
      );

      if (usable === true) return null;
      const { name, brand } = integrationPage(slug);

      // Google takes the address as its login hint, so the user cannot repair another account.
      const query: Record<string, string> =
        target.provider === "google" ? { [OAUTH_LOGIN_HINT_PARAM]: target.address } : {};

      return {
        key,
        integration: slug,
        action: "reconnect",
        name,
        icon: { kind: "brand", brand },
        line: needLine(`${name} on ${target.address}`, need),
        cta: `Reconnect ${name}`,
        repair: { path: `${integrationRoutePrefix(target.provider)}/connect`, query },
      };
    }

    case "mcp_connection": {
      const connection = proof.mcpConnections?.find((c) => c.id === target.connectionId);

      // Still loading, or removed: no connection is left to repair.
      if (!connection) return null;

      const alerted = proof.status.mcpAlerts.some((a) => a.connectionId === connection.id);

      if (!alerted && connection.status === "ready") return null;

      // A catalog integration keeps its own name and mark. `mcp` names no product, so the
      // connection's own label and site name it.
      const page = isCatalogSlug(slug) ? integrationPage(slug) : null;
      const name = page ? page.name : connection.label;

      return {
        key,
        integration: slug,
        action: "reconnect",
        name,
        icon: page
          ? { kind: "brand", brand: page.brand }
          : { kind: "favicon", domain: mcpConnectionFaviconDomain(connection) },
        line: needLine(name, need),
        cta: `Reconnect ${name}`,
        // OAuth goes to consent, any other connection reconnects.
        repair: { path: mcpConnectionAuthorizePath(connection.id), query: {} },
      };
    }

    default:
      return assertNever(target, "repair target");
  }
}

function needLine(subject: string, need: ReconnectNudge["repair"]["need"]): string {
  switch (need.kind) {
    case "reauth":
      return `${subject} needs to be reconnected.`;
    case "scopes":
      return `${subject} needs permission.`;
    default:
      return assertNever(need, "repair need");
  }
}
