import {
  assertNever,
  CREDENTIAL_PROVIDERS,
  credentialAccountLabel,
  credentialProviderOf,
  credentialSatisfies,
  GOOGLE_SLUGS,
  INTEGRATIONS,
  isCredentialProvider,
  CODE_MODE_READ_PATH_FEATURE_KEY,
  isPassthroughPreferenceOff,
  isPassthroughPreferenceOn,
  LIVE_PROVIDER_SLUGS,
  LIVE_PROVIDERS,
  PASSTHROUGH_PREFERENCE_KEYS,
  SUPPORTED_PASSTHROUGH_SLUGS,
  recordFromKeys,
  selectGithubAccountRow,
  type CredentialProvider,
  type CredentialRowsByProvider,
  type CredentialSpec,
  type DeliveryAlert,
  type GoogleAccountRepair,
  type GoogleSlug,
  type IntegrationAvailability,
  type IntegrationAvailabilitySnapshot,
  type IntegrationConnection,
  type IntegrationStatus,
  type LoadableIntegrationSlug,
  type McpConnectionAlert,
  type ProviderAvailability,
  type SupportedPassthroughSlug,
} from "@alfred/contracts";
import { accountRepairTarget } from "@alfred/contracts/app-errors";
import { db } from "@alfred/db";
import { integrationCredentials, type IntegrationCredential } from "@alfred/db/schemas";
import { getGoogleMcpAccount } from "@alfred/integrations/google";
import { asc, eq } from "drizzle-orm";
import { settings } from "@alfred/assistant/settings";
import { gmailPushStaleStatus, readGmailDeliveryFacts } from "./ingestion/gmail-delivery-facts";
import { readBrokenConnections, readDeliveryAlerts, toDeliveryAlerts } from "./delivery-alerts";
import { readMcpConnectionAlertFacts, type McpConnectionAlertFact } from "./mcp/connection-alerts";
import { mcpCredentialRepair } from "./mcp/repair";
import { logger } from "@alfred/logging";

/**
 * Short on purpose: the dispatch floor must see a revoked grant. Inside the window,
 * a stale call just fails with the provider's auth error.
 */
const AVAILABILITY_MEMO_TTL_MS = 3_000;

interface AvailabilityMemoEntry {
  readAt: number;
  snapshot: Promise<IntegrationAvailabilitySnapshot>;
}

const availabilityMemo = new Map<string, AvailabilityMemoEntry>();

/**
 * Per-integration health, memoized per user for {@link AVAILABILITY_MEMO_TTL_MS}.
 * The dispatch floor reads it on every call. Caching the promise merges concurrent callers;
 * a rejected read is evicted. Expiry is by time, so writers need not bust it.
 */
export function readIntegrationAvailability(
  userId: string,
): Promise<IntegrationAvailabilitySnapshot> {
  const now = Date.now();
  const cached = availabilityMemo.get(userId);

  if (cached && now - cached.readAt < AVAILABILITY_MEMO_TTL_MS) return cached.snapshot;

  // Nothing else removes entries, so this sweep bounds the map.
  for (const [key, entry] of availabilityMemo) {
    if (now - entry.readAt >= AVAILABILITY_MEMO_TTL_MS) availabilityMemo.delete(key);
  }

  const pending = loadIntegrationAvailability(userId).catch((err: unknown) => {
    availabilityMemo.delete(userId);
    throw err;
  });

  availabilityMemo.set(userId, { readAt: now, snapshot: pending });

  return pending;
}

/** Bypass the short dispatch memo for approval-time readiness revalidation. */
export async function readFreshIntegrationAvailability(
  userId: string,
): Promise<IntegrationAvailabilitySnapshot> {
  availabilityMemo.delete(userId);

  return readIntegrationAvailability(userId);
}

/**
 * `GET /api/integrations`. Skips the memo: the web refetches right after a
 * connect or disconnect and must see the change.
 */
export async function readIntegrationStatus(userId: string): Promise<IntegrationStatus> {
  const byProvider = await loadCredentialRowsByProvider(userId);

  const [gmailDelivery, deliveryAlerts, mcp] = await Promise.all([
    readGmailDeliveryFacts(userId),
    readWireDeliveryAlerts(userId, byProvider),
    readWireMcpAlerts(userId),
  ]);

  const rowsOf = (provider: CredentialProvider): readonly AvailabilityRow[] =>
    byProvider.get(provider) ?? [];

  const integrations = recordFromKeys(LIVE_PROVIDER_SLUGS, (slug): IntegrationConnection => {
    const spec = INTEGRATIONS[slug].credential;
    const rows = rowsOf(credentialProviderOf(slug));

    return {
      health: resolveIntegrationAvailability(spec, rows).health,
      accounts: rows
        .filter((row) => credentialSatisfies(spec, row))
        .map((row) => ({
          id: row.credentialId,
          accountLabel: credentialAccountLabel(row) ?? row.accountId,
          connectedAt: row.createdAt.toISOString(),
          pushStale: gmailPushStaleStatus(gmailDelivery, row, slug),
        })),
    };
  });

  // Only providers with an `active` row. `missing` lists the live slugs each row fails.
  const providers: IntegrationStatus["providers"] = {};

  for (const provider of CREDENTIAL_PROVIDERS) {
    const active = rowsOf(provider).filter((row) => row.status === "active");

    if (active.length === 0) continue;
    const entries = LIVE_PROVIDERS.filter((entry) => entry.provider === provider);
    providers[provider] = active.map((row) => ({
      accountId: row.accountId,
      accountLabel: credentialAccountLabel(row),
      missing: entries
        .filter((entry) => !credentialSatisfies(entry.credential, row))
        .map((entry) => entry.slug),
    }));
  }

  return {
    integrations,
    providers,
    deliveryAlerts,
    mcpAlerts: mcp.facts.map(({ alert }) => alert),
    googleAccountRepairs: googleAccountRepairs(rowsOf("google"), mcp),
  };
}

/**
 * Each Google account that cannot serve each of its products (ADR-0138 amendment 2026-12-07,
 * decision 1), oldest first. A failed sign-in also takes the alerts of the Google Workspace MCP
 * connections that borrow the account, because its Reconnect repairs them.
 */
function googleAccountRepairs(
  rows: readonly AvailabilityRow[],
  mcp: WireMcpAlerts,
): GoogleAccountRepair[] {
  return rows.flatMap((row): GoogleAccountRepair[] => {
    const repair = {
      credentialId: row.credentialId,
      target: accountRepairTarget({
        provider: "google",
        accountId: row.accountId,
        accountLabel: row.accountLabel,
      }),
    };

    switch (row.status) {
      case "needs_reauth": {
        const borrowed = mcp.borrowedGoogleAccountId === row.accountId;

        return [
          {
            ...repair,
            reason: "reauth",
            integrations: [...GOOGLE_SLUGS],
            mcpConnectionIds: borrowed
              ? mcp.facts.flatMap(({ alert, borrowsGoogleCredential }) =>
                  borrowsGoogleCredential ? [alert.connectionId] : [],
                )
              : [],
          },
        ];
      }

      case "active": {
        const missing = GOOGLE_SLUGS.filter(
          (slug: GoogleSlug) => !credentialSatisfies(INTEGRATIONS[slug].credential, row),
        );

        return missing.length === 0
          ? []
          : [{ ...repair, reason: "scopes", integrations: missing, mcpConnectionIds: [] }];
      }

      default:
        return assertNever(row.status, "credential status");
    }
  });
}

/**
 * Delivery alerts (ADR-0100), or none on failure. A throw here must not blank
 * every integration tile. Gmail's facts are read twice per poll, to keep the
 * health reader free of a Gmail parameter.
 */
async function readWireDeliveryAlerts(
  userId: string,
  rows: CredentialRowsByProvider,
): Promise<DeliveryAlert[]> {
  try {
    return toDeliveryAlerts(await readDeliveryAlerts(userId, rows));
  } catch (err) {
    logger.error({ err }, `[integrations] inbound delivery health read failed for user=${userId}`);

    return [];
  }
}

/**
 * The MCP alerts of the status read, and the Google account that the Google Workspace connections
 * borrow (ADR-0126): the oldest Google row, by the rule of the token read itself.
 */
interface WireMcpAlerts {
  facts: readonly McpConnectionAlertFact[];
  borrowedGoogleAccountId: string | null;
}

/**
 * MCP alerts (ADR-0100 amendment 2026-10-28, item 4), or none on failure, for the same reason.
 * When the borrowed account is unknown, no alert joins an account, so each alert keeps its own
 * row, and its route still binds the borrowed account.
 */
async function readWireMcpAlerts(userId: string): Promise<WireMcpAlerts> {
  let facts: McpConnectionAlertFact[];

  try {
    facts = await readMcpConnectionAlertFacts(userId);
  } catch (err) {
    logger.error({ err }, `[integrations] MCP connection alert read failed for user=${userId}`);

    return { facts: [], borrowedGoogleAccountId: null };
  }

  if (!facts.some((fact) => fact.borrowsGoogleCredential)) {
    return { facts, borrowedGoogleAccountId: null };
  }

  try {
    const borrowed = await getGoogleMcpAccount(userId);

    return { facts, borrowedGoogleAccountId: borrowed?.accountId ?? null };
  } catch (err) {
    logger.error({ err }, `[integrations] borrowed Google account read failed for user=${userId}`);

    return { facts, borrowedGoogleAccountId: null };
  }
}

/** The briefing retains each account and the permission or sign-in it needs. */
export interface BriefingBrokenConnections {
  integrations: DeliveryAlert[];
  mcp: McpConnectionAlert[];
}

/**
 * The broken connections for one briefing (ADR-0100 amendment 2026-10-28): the alert rule
 * without the banner's credential or integration dedup, plus the MCP connections
 * the user must repair. A read fault throws, unlike {@link readWireDeliveryAlerts}: an empty
 * list here would let a quiet morning suppress a briefing that could not check its connections.
 * The gather fails and the run retries.
 */
export async function readBriefingBrokenConnections(
  userId: string,
): Promise<BriefingBrokenConnections> {
  const rows = await loadCredentialRowsByProvider(userId);

  const [integrations, facts] = await Promise.all([
    readBrokenConnections(userId, rows),
    readMcpConnectionAlertFacts(userId),
  ]);

  const borrowed = facts.some((fact) => fact.borrowsGoogleCredential)
    ? await getGoogleMcpAccount(userId)
    : null;

  const mcp = facts.map(({ alert, borrowsGoogleCredential }): McpConnectionAlert => {
    if (alert.repair !== "reconnect") return alert;

    return {
      ...alert,
      credentialRepair: mcpCredentialRepair(
        alert.connectionId,
        alert.missingScopes,
        borrowsGoogleCredential ? borrowed : null,
      ),
    };
  });

  return { integrations, mcp };
}

/** Not the `CredentialRow` of `@alfred/integrations/google`, which is a token row. */
type AvailabilityRow = ProviderAvailability & Pick<IntegrationCredential, "createdAt">;

/** Oldest first, so "the first row" is the first connected account for every reader. */
export async function loadCredentialRowsByProvider(
  userId: string,
): Promise<Map<CredentialProvider, AvailabilityRow[]>> {
  const rows = await db()
    .select({
      id: integrationCredentials.id,
      provider: integrationCredentials.provider,
      accountId: integrationCredentials.accountId,
      status: integrationCredentials.status,
      scopes: integrationCredentials.scopes,
      installationId: integrationCredentials.installationId,
      accountLabel: integrationCredentials.accountLabel,
      metadata: integrationCredentials.metadata,
      createdAt: integrationCredentials.createdAt,
    })
    .from(integrationCredentials)
    .where(eq(integrationCredentials.userId, userId))
    .orderBy(asc(integrationCredentials.createdAt), asc(integrationCredentials.id));

  const byProvider = new Map<CredentialProvider, AvailabilityRow[]>();

  for (const row of rows) {
    // A miss is registry-versus-CHECK drift. Fail loud; do not hide a connected provider.
    if (!isCredentialProvider(row.provider)) {
      throw new Error(
        `[availability] integration_credentials.provider ${JSON.stringify(row.provider)} is not a registry provider; the CHECK constraint and the registry disagree`,
      );
    }

    const list = byProvider.get(row.provider) ?? [];
    list.push({
      credentialId: row.id,
      accountId: row.accountId,
      status: row.status,
      scopes: new Set(row.scopes),
      installationId: row.installationId,
      accountLabel: row.accountLabel,
      metadata: row.metadata,
      createdAt: row.createdAt,
    });
    byProvider.set(row.provider, list);
  }

  return byProvider;
}

/** The connected rule (ADR-0093): no rows is `null`, rows that all fail it are `needs_reauth`. */
function resolveIntegrationAvailability(
  spec: CredentialSpec,
  providerRows: readonly ProviderAvailability[],
): IntegrationAvailability {
  if (providerRows.length === 0) return { health: null, accountLabel: null };
  const satisfying = providerRows.filter((row) => credentialSatisfies(spec, row));
  // An org install leaves GitHub with a second row, so the card names the row the tools
  // would use rather than the first one that satisfies the rule.
  const active = spec.shape === "github_app" ? selectGithubAccountRow(satisfying) : satisfying[0];

  return {
    health: active ? "active" : "needs_reauth",
    accountLabel: active ? credentialAccountLabel(active) : null,
  };
}

async function loadIntegrationAvailability(
  userId: string,
): Promise<IntegrationAvailabilitySnapshot> {
  const [byProvider, prefRows] = await Promise.all([
    loadCredentialRowsByProvider(userId),
    settings({ userId }).all(),
  ]);

  const prefByKey = new Map(prefRows.map((row) => [row.key, row.value]));
  const passthroughEnabled = new Map<SupportedPassthroughSlug, boolean>();

  for (const slug of SUPPORTED_PASSTHROUGH_SLUGS) {
    passthroughEnabled.set(
      slug,
      isPassthroughPreferenceOn(prefByKey.get(PASSTHROUGH_PREFERENCE_KEYS[slug])),
    );
  }

  const availability = new Map<LoadableIntegrationSlug, IntegrationAvailability>();

  for (const entry of LIVE_PROVIDERS) {
    availability.set(
      entry.slug,
      resolveIntegrationAvailability(entry.credential, byProvider.get(entry.provider) ?? []),
    );
  }

  return {
    integrations: availability,
    providers: byProvider,
    passthroughEnabled,
    // ADR-0124 amendment 2026-11-19: on by default. Only an explicit off row turns it off.
    codeModeReadPath: !isPassthroughPreferenceOff(prefByKey.get(CODE_MODE_READ_PATH_FEATURE_KEY)),
  };
}
