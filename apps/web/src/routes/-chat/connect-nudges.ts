import {
  assertNever,
  connectNudgeGroupKey,
  credentialProviderOf,
  integrationConnectPath,
  integrationRoutePrefix,
  isCatalogSlug,
  isLiveProviderSlug,
  mcpConnectionAuthorizePath,
  mergeConnectNudges,
  type ChatConnectNudge,
  type CredentialProvider,
  type IntegrationSlug,
} from "@alfred/contracts";
import {
  repairNeedKey,
  type RepairCheckItem,
  type RepairNeed,
  type RepairState,
} from "@alfred/contracts/app-errors";
import {
  OAUTH_EXPECTED_ACCOUNT_PARAM,
  OAUTH_LOGIN_HINT_PARAM,
} from "@alfred/contracts/oauth-return";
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

/** One repair offer row, resolved against the integration catalog. */
export interface ConnectNudgeView {
  /** `connectNudgeGroupKey`: one row for each target, and one connect for each provider. */
  key: string;
  action: ChatConnectNudge["action"];
  icon: ConnectNudgeIcon;
  /** "Contacts on you@example.com needs permission." */
  line: string;
  /** "Reconnect Contacts" */
  cta: string;
  /** The button's accessible name. It names the account, so two rows never read the same. */
  label: string;
  /** The server could not check the target, so the row stays and offers a new check. */
  unchecked: boolean;
  repair: ConnectNudgeRepair;
}

/** The facts of one row and the question that the server answers for it. */
export interface RepairGroup {
  key: string;
  nudges: readonly ChatConnectNudge[];
  check: RepairCheckItem;
}

/** The MCP connection facts that a row names (label and site). Not a proof of health. */
export type McpConnectionNames = ReadonlyArray<
  Pick<McpConnection, "id" | "label" | "endpointOrigin">
>;

export interface PersistedToolCallSplit {
  cards: ResolvedToolCall[];
  nudges: ChatConnectNudge[];
}

/**
 * Split a persisted turn into cards and repair facts, deduped like the live stream: one fact for
 * each `connectNudgeKey`, in the order of first appearance. A bounce must never draw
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
 * Group the facts into rows: one connect for each provider, one reconnect for each target. Each row
 * asks the server one question with every need that its facts carry, so the repair of one need
 * cannot hide another (ADR-0138 amendment 2026-12-07, decision 1). A slug with no connect flow
 * (`mcp`, `system`) gets no connect row.
 */
export function repairGroups(nudges: readonly ChatConnectNudge[]): RepairGroup[] {
  const groups = new Map<string, ChatConnectNudge[]>();

  for (const nudge of nudges) {
    if (nudge.action === "connect" && !isLiveProviderSlug(nudge.integration)) continue;
    const key = connectNudgeGroupKey(nudge);
    groups.set(key, [...(groups.get(key) ?? []), nudge]);
  }

  return [...groups].flatMap(([key, facts]): RepairGroup[] => {
    const [first] = facts;

    if (first === undefined) return [];
    const integrations = uniqueSlugs(facts);

    if (first.action === "connect") {
      return [{ key, nudges: facts, check: { action: "connect", integrations } }];
    }

    const needs = new Map<string, RepairNeed>();

    for (const fact of facts) {
      if (fact.action === "reconnect") needs.set(repairNeedKey(fact.repair.need), fact.repair.need);
    }

    return [
      {
        key,
        nudges: facts,
        check: {
          action: "reconnect",
          integrations,
          target: first.repair.target,
          needs: [...needs.values()],
        },
      },
    ];
  });
}

/**
 * The rows that still need the user. `states` is the server's answer in the order of `groups`:
 * `undefined` while it loads (no stale row flashes), or `"failed"` when the check failed, so each
 * row stays with a new check. A `usable` or `gone` target has no row.
 */
export function presentRepairGroups(
  groups: readonly RepairGroup[],
  states: readonly RepairState[] | "failed" | undefined,
  mcpConnections: McpConnectionNames | undefined,
): ConnectNudgeView[] {
  if (states === undefined) return [];

  return groups.flatMap((group, index): ConnectNudgeView[] => {
    const state = states === "failed" ? "unknown" : (states[index] ?? "unknown");

    if (state === "usable" || state === "gone") return [];
    const view = groupView(group, mcpConnections);

    return view ? [{ ...view, unchecked: state === "unknown" }] : [];
  });
}

type GroupView = Omit<ConnectNudgeView, "unchecked">;

function groupView(
  group: RepairGroup,
  mcpConnections: McpConnectionNames | undefined,
): GroupView | null {
  const { check, key } = group;

  if (check.action === "connect") {
    const slugs = check.integrations.filter(isLiveProviderSlug);
    const [first] = slugs;

    if (first === undefined) return null;
    const names = joinNames(slugs.map((slug) => integrationPage(slug).name));
    const provider = credentialProviderOf(first);
    const cta = slugs.length === 1 ? `Connect ${names}` : `Connect ${PROVIDER_NAMES[provider]}`;

    return {
      key,
      action: "connect",
      icon: { kind: "brand", brand: integrationPage(first).brand },
      line: `${names} ${slugs.length === 1 ? "isn't" : "aren't"} connected.`,
      cta,
      label: cta,
      // The full grant (ADR-0044), as every other connect door.
      repair: { path: integrationConnectPath(first), query: {} },
    };
  }

  const { target, needs, integrations } = check;
  const need = needs.some((each) => each.kind === "reauth") ? "reauth" : "scopes";

  switch (target.kind) {
    case "account": {
      const slugs = integrations.filter(isCatalogSlug);
      const [first] = slugs;

      if (first === undefined) return null;
      const names = joinNames(slugs.map((slug) => integrationPage(slug).name));
      const subject = `${names} on ${target.address}`;
      const what = slugs.length === 1 ? names : PROVIDER_NAMES[target.provider];

      // Google takes the address as its login hint, so the consent opens on that account. The
      // account id binds the repair: the callback refuses another account.
      const query: Record<string, string> =
        target.provider === "google"
          ? {
              [OAUTH_LOGIN_HINT_PARAM]: target.address,
              [OAUTH_EXPECTED_ACCOUNT_PARAM]: target.accountId,
            }
          : {};

      return {
        key,
        action: "reconnect",
        icon: { kind: "brand", brand: integrationPage(first).brand },
        line: needLine(subject, slugs.length, need),
        cta: `Reconnect ${what}`,
        label: `Reconnect ${what} for ${target.address}`,
        repair: { path: `${integrationRoutePrefix(target.provider)}/connect`, query },
      };
    }

    case "mcp_connection": {
      const connection = mcpConnections?.find((c) => c.id === target.connectionId);
      const [slug] = integrations;
      // A catalog integration keeps its own name and mark. `mcp` names no product, so the
      // connection's own label and site name it.
      const page = slug !== undefined && isCatalogSlug(slug) ? integrationPage(slug) : null;
      let icon: ConnectNudgeIcon;
      let name: string;

      if (page) {
        icon = { kind: "brand", brand: page.brand };
        name = page.name;
      } else if (connection) {
        icon = { kind: "favicon", domain: mcpConnectionFaviconDomain(connection) };
        name = connection.label;
      } else {
        // The names of a user-added server are still loading. The server already said it needs
        // the user, so the row draws when they arrive.
        return null;
      }

      return {
        key,
        action: "reconnect",
        icon,
        line: needLine(name, 1, need),
        cta: `Reconnect ${name}`,
        label: `Reconnect ${connection?.label ?? name}`,
        // OAuth goes to consent, any other connection reconnects.
        repair: { path: mcpConnectionAuthorizePath(target.connectionId), query: {} },
      };
    }

    default:
      return assertNever(target, "repair target");
  }
}

/** The account owner's name, for a row that repairs more than one product. */
const PROVIDER_NAMES = {
  google: "Google",
  github: "GitHub",
  vercel: "Vercel",
} as const satisfies Record<CredentialProvider, string>;

function uniqueSlugs(facts: readonly ChatConnectNudge[]): [IntegrationSlug, ...IntegrationSlug[]] {
  const [first, ...rest] = [...new Set(facts.map((fact) => fact.integration))];

  if (first === undefined) throw new Error("repair group with no facts");

  return [first, ...rest];
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");

  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function needLine(subject: string, count: number, need: RepairNeed["kind"]): string {
  const verb = count === 1 ? "needs" : "need";

  switch (need) {
    case "reauth":
      return `${subject} ${verb} to be reconnected.`;
    case "scopes":
      return `${subject} ${verb} permission.`;
    default:
      return assertNever(need, "repair need");
  }
}
