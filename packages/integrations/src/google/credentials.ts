import {
  assertNever,
  unmetScopeRule,
  type AccountPersona,
  type GoogleScope,
  type ScopeRule,
} from "@alfred/contracts";
import { db } from "@alfred/db";
import { credentialBinding, credentialVault } from "@alfred/db/credential-vault";
import { integrationCredentials, type IntegrationCredential } from "@alfred/db/schemas";
import { and, asc, eq, sql } from "drizzle-orm";
import { upsertIntegrationCredential } from "../shared/credential-upsert";
import { GOOGLE_EXCHANGE_METADATA_KEYS, type GoogleExchangeMetadata } from "./credential-metadata";
import { GoogleReauthRequiredError, refreshAccessToken } from "./oauth";

/**
 * Google credential storage. `getFreshAccessToken` refreshes on demand, not on a cron.
 * Tokens are sealed right before a write and opened right after a read (#453).
 */

/** Refresh when less than one minute remains. */
const REFRESH_THRESHOLD_MS = 60_000;

type DbExecutor =
  | ReturnType<typeof db>
  | Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];

export interface UpsertCredentialsArgs {
  userId: string;
  accountId: string;
  accountLabel?: string | null | undefined;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  scopes: string[];
  /** Replaces only the exchange-owned keys on a reconnect. */
  metadata?: GoogleExchangeMetadata | undefined;
  /** Detected from `hd`. Omit to keep the column, so a user override survives a reconnect. */
  persona?: AccountPersona | null | undefined;
}

/**
 * A reconnect of the same account updates the row in place. The conflict target includes
 * `accountId` (the Google `sub`), so a different Google account always gets its own row.
 */
export async function upsertCredential(
  args: UpsertCredentialsArgs,
  ex: DbExecutor = db(),
): Promise<{ id: string }> {
  return upsertIntegrationCredential(
    {
      userId: args.userId,
      provider: "google",
      accountId: args.accountId,
      accountLabel: args.accountLabel ?? null,
      accessToken: args.accessToken,
      refreshToken: args.refreshToken,
      expiresAt: args.expiresAt,
      scopes: args.scopes,
      // Same `sub`, so the same mailbox: keep the watch and label caches, replace the exchange keys.
      metadata: { ownedKeys: GOOGLE_EXCHANGE_METADATA_KEYS, values: args.metadata ?? {} },
      persona: args.persona,
    },
    ex,
  );
}

export type CredentialRow = Pick<
  IntegrationCredential,
  "id" | "userId" | "accountId" | "accountLabel" | "scopes" | "status"
>;

interface StoredCredentialRow extends CredentialRow {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date | null;
}

interface LoadCredentialOptions {
  ex?: DbExecutor;
  lockForUpdate?: boolean;
  /** Match only this user's Google row, so a foreign or non-Google id reads as absent. */
  ownerId?: string;
}

async function loadCredential(
  credentialId: string,
  { ex = db(), lockForUpdate = false, ownerId }: LoadCredentialOptions = {},
): Promise<StoredCredentialRow | null> {
  const query = ex
    .select({
      id: integrationCredentials.id,
      userId: integrationCredentials.userId,
      accountId: integrationCredentials.accountId,
      accountLabel: integrationCredentials.accountLabel,
      accessToken: integrationCredentials.accessToken,
      refreshToken: integrationCredentials.refreshToken,
      expiresAt: integrationCredentials.expiresAt,
      scopes: integrationCredentials.scopes,
      status: integrationCredentials.status,
    })
    .from(integrationCredentials)
    .where(
      and(
        eq(integrationCredentials.id, credentialId),
        ownerId === undefined ? undefined : eq(integrationCredentials.userId, ownerId),
        ownerId === undefined ? undefined : eq(integrationCredentials.provider, "google"),
      ),
    );

  const rows = lockForUpdate ? await query.for("update") : await query;
  const row = rows[0];

  if (!row) return null;

  if (!row.refreshToken) return null;
  const vault = credentialVault();

  return {
    id: row.id,
    userId: row.userId,
    accountId: row.accountId,
    accountLabel: row.accountLabel,
    accessToken: vault.open(
      row.accessToken,
      credentialBinding(integrationCredentials.accessToken, row),
    ),
    refreshToken: vault.open(
      row.refreshToken,
      credentialBinding(integrationCredentials.refreshToken, row),
    ),
    expiresAt: row.expiresAt,
    scopes: row.scopes,
    status: row.status,
  };
}

function requireActiveCredential(
  cred: StoredCredentialRow | null,
  credentialId: string,
): StoredCredentialRow {
  if (!cred) throw new Error(`[google.credentials] not found: ${credentialId}`);

  if (cred.status !== "active") {
    throw new Error(`[google.credentials] not active: ${credentialId} (status=${cred.status})`);
  }

  return cred;
}

function isExpiringSoon(cred: StoredCredentialRow): boolean {
  return !cred.expiresAt || cred.expiresAt.getTime() - Date.now() < REFRESH_THRESHOLD_MS;
}

type RefreshResolution =
  | { kind: "token"; accessToken: string }
  | { kind: "reauth"; error: GoogleReauthRequiredError };

/**
 * A usable token, refreshed when near expiry. Throws when the row is gone or not active.
 * @internal For provider clients and background callers with no ToolExecuteContext.
 */
export async function getFreshAccessToken(credentialId: string): Promise<string> {
  return freshAccessToken(
    requireActiveCredential(await loadCredential(credentialId), credentialId),
  );
}

/** The account of a row that a reconnect must repair (ADR-0138 amendment 2026-12-07). */
export type GoogleRepairAccount = Pick<CredentialRow, "accountId" | "accountLabel">;

/**
 * Why an owned token read gave no token. Each state has its own repair, so the caller must not
 * fold them into one: `absent` (no such row of this user, or no refresh token) is a connect,
 * `needs_reauth` is a reconnect of `account`, and `missing_scope` is a reconnect of `account`
 * that grants `missing`.
 */
export type OwnedAccessToken =
  | { kind: "token"; accessToken: string }
  | { kind: "absent" }
  | { kind: "needs_reauth"; account: GoogleRepairAccount }
  | { kind: "missing_scope"; account: GoogleRepairAccount; unmet: ScopeRule<GoogleScope> };

/**
 * The token of one of this user's active Google rows that satisfies `rule`, read once. A refresh
 * that Google refuses, or that finds the row already `needs_reauth` (another worker was refused
 * first), reads as `needs_reauth`: the same fact, with the same repair.
 * @internal Package-private: the user-bound Google client's token resolver is the only caller.
 */
export async function getOwnedFreshAccessToken(args: {
  userId: string;
  credentialId: string;
  rule: ScopeRule<GoogleScope>;
}): Promise<OwnedAccessToken> {
  const current = await loadCredential(args.credentialId, { ownerId: args.userId });

  if (current === null) return { kind: "absent" };
  const account = { accountId: current.accountId, accountLabel: current.accountLabel };

  switch (current.status) {
    case "needs_reauth":
      return { kind: "needs_reauth", account };
    case "active":
      break;
    default:
      return assertNever(current.status, "credential status");
  }

  const unmet = unmetScopeRule(current.scopes, args.rule);

  if (unmet !== null) return { kind: "missing_scope", account, unmet };

  try {
    return { kind: "token", accessToken: await freshAccessToken(current) };
  } catch (err) {
    if (err instanceof GoogleReauthRequiredError) return { kind: "needs_reauth", account };

    throw err;
  }
}

/**
 * The row that the Google Workspace MCP servers borrow (ADR-0126): the user's oldest Google row,
 * so a second account never moves the MCP surface. The token read and the repair target both use
 * this rule, so a repair of a Google MCP failure names the account that the connection borrows.
 */
async function googleMcpRow(
  userId: string,
): Promise<{ id: string; accountId: string; accountLabel: string | null } | undefined> {
  const [oldest] = await db()
    .select({
      id: integrationCredentials.id,
      accountId: integrationCredentials.accountId,
      accountLabel: integrationCredentials.accountLabel,
    })
    .from(integrationCredentials)
    .where(
      and(eq(integrationCredentials.userId, userId), eq(integrationCredentials.provider, "google")),
    )
    .orderBy(asc(integrationCredentials.createdAt), asc(integrationCredentials.id))
    .limit(1);

  return oldest;
}

/** The account that the Google Workspace MCP servers borrow. `null` when no Google row exists. */
export async function getGoogleMcpAccount(userId: string): Promise<GoogleRepairAccount | null> {
  const row = await googleMcpRow(userId);

  return row ? { accountId: row.accountId, accountLabel: row.accountLabel } : null;
}

/**
 * The access token that the Google Workspace MCP servers borrow, from `googleMcpRow`. `null` when
 * that row is absent, holds no refresh token, or is not active, and when Google refuses the
 * refresh (the row becomes `needs_reauth`). The caller then asks the user to reconnect Google.
 * Other refresh failures throw, because they can pass.
 */
export async function getGoogleMcpAccessToken(userId: string): Promise<string | null> {
  const oldest = await googleMcpRow(userId);

  if (!oldest) return null;
  const current = await loadCredential(oldest.id, { ownerId: userId });

  if (current?.status !== "active") return null;

  try {
    return await freshAccessToken(current);
  } catch (err) {
    if (err instanceof GoogleReauthRequiredError) return null;

    throw err;
  }
}

async function freshAccessToken(current: StoredCredentialRow): Promise<string> {
  const credentialId = current.id;

  if (!isExpiringSoon(current)) return current.accessToken;

  const resolution = await db().transaction(async (tx): Promise<RefreshResolution> => {
    // Lock and re-read so only one worker calls Google; the others use its token.
    const locked = await loadCredential(credentialId, { ex: tx, lockForUpdate: true });

    // Another worker's refresh was refused first. Same fact, same repair, as a refusal here.
    if (locked?.status === "needs_reauth") {
      return {
        kind: "reauth",
        error: new GoogleReauthRequiredError("another refresh marked the credential needs_reauth"),
      };
    }

    const cred = requireActiveCredential(locked, credentialId);

    if (!isExpiringSoon(cred)) return { kind: "token", accessToken: cred.accessToken };

    let refreshed: Awaited<ReturnType<typeof refreshAccessToken>>;

    try {
      refreshed = await refreshAccessToken(cred.refreshToken);
    } catch (err) {
      if (err instanceof GoogleReauthRequiredError) {
        // Leave "active" so `findCredentialsNeedingPoll` stops retrying and the UI asks to reconnect.
        await tx
          .update(integrationCredentials)
          .set({ status: "needs_reauth" })
          .where(eq(integrationCredentials.id, credentialId));

        // Return, not throw, so the status change commits.
        return { kind: "reauth", error: err };
      }

      throw err;
    }

    await tx
      .update(integrationCredentials)
      .set({
        accessToken: credentialVault().seal(
          refreshed.accessToken,
          credentialBinding(integrationCredentials.accessToken, cred),
        ),
        refreshToken: credentialVault().seal(
          refreshed.refreshToken ?? cred.refreshToken,
          credentialBinding(integrationCredentials.refreshToken, cred),
        ),
        expiresAt: refreshed.expiresAt,
        // Google sometimes omits scopes on refresh.
        scopes: refreshed.scopes.length ? refreshed.scopes : cred.scopes,
        lastRefreshedAt: new Date(),
      })
      .where(eq(integrationCredentials.id, credentialId));

    return { kind: "token", accessToken: refreshed.accessToken };
  });

  if (resolution.kind === "reauth") throw resolution.error;

  return resolution.accessToken;
}

export async function listCredentials(
  userId: string,
  provider?: "google",
): Promise<CredentialRow[]> {
  const where = provider
    ? and(eq(integrationCredentials.userId, userId), eq(integrationCredentials.provider, provider))
    : eq(integrationCredentials.userId, userId);

  // Test presence in SQL so no ciphertext leaves Postgres.
  const rows = await db()
    .select({
      id: integrationCredentials.id,
      userId: integrationCredentials.userId,
      accountId: integrationCredentials.accountId,
      accountLabel: integrationCredentials.accountLabel,
      scopes: integrationCredentials.scopes,
      status: integrationCredentials.status,
      hasRefreshToken: sql<boolean>`${integrationCredentials.refreshToken} IS NOT NULL`,
    })
    .from(integrationCredentials)
    .where(where);

  return rows
    .filter((r) => r.hasRefreshToken)
    .map((r) => ({
      id: r.id,
      userId: r.userId,
      accountId: r.accountId,
      accountLabel: r.accountLabel,
      scopes: r.scopes,
      status: r.status,
    }));
}
