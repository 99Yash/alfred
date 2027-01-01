import { serverEnv } from "@alfred/env/server";
import { z } from "zod";

import { INTEGRATION_FETCH_TIMEOUT_MS } from "../shared/authed-fetch";

/**
 * Vercel integration OAuth (https://vercel.com/docs/integrations/sign-in). The install URL
 * is the authorize step. A team install returns `team_id`. The code exchange gives a token with no
 * expiry until the owner turns on "Expire Long-Lived Access Tokens"; after that it gives one that
 * lives for an hour. API calls use {@link requestVercelInstallationToken}, not that token.
 */

const VERCEL_TOKEN_URL = "https://api.vercel.com/v2/oauth/access_token";

export interface VercelOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  appSlug: string;
}

export function getVercelOAuthConfig(): VercelOAuthConfig {
  const env = serverEnv();

  if (
    !env.VERCEL_CLIENT_ID ||
    !env.VERCEL_CLIENT_SECRET ||
    !env.VERCEL_REDIRECT_URI ||
    !env.VERCEL_APP_SLUG
  ) {
    throw new Error(
      "[vercel.oauth] Vercel is not configured — set VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET, VERCEL_REDIRECT_URI, VERCEL_APP_SLUG",
    );
  }

  return {
    clientId: env.VERCEL_CLIENT_ID,
    clientSecret: env.VERCEL_CLIENT_SECRET,
    redirectUri: env.VERCEL_REDIRECT_URI,
    appSlug: env.VERCEL_APP_SLUG,
  };
}

export function isVercelConfigured(): boolean {
  try {
    getVercelOAuthConfig();

    return true;
  } catch {
    return false;
  }
}

/** Vercel adds `code`, `configurationId`, and `teamId` to the callback. */
export function buildVercelInstallUrl(state: string): string {
  const cfg = getVercelOAuthConfig();
  const url = new URL(`https://vercel.com/integrations/${cfg.appSlug}/new`);
  url.searchParams.set("state", state);

  return url.toString();
}

export interface VercelTokenResult {
  accessToken: string;
  tokenType: string;
  /** `null` for a token with no expiry. */
  expiresAt: Date | null;
  installationId: string | null;
  userId: string | null;
  teamId: string | null;
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  installation_id: z.string().nullish(),
  user_id: z.string().nullish(),
  team_id: z.string().nullish(),
  expires_in: z.number().positive().nullish(),
});

export async function exchangeVercelCode(code: string): Promise<VercelTokenResult> {
  return requestVercelToken("token exchange", {
    code,
    redirect_uri: getVercelOAuthConfig().redirectUri,
  });
}

/**
 * A short-lived token of one installation (`icfg_…`), with the scopes that the user approved.
 * Vercel gives no refresh token: a new token is the same request again. The request does not change
 * the stored long-lived token.
 * https://vercel.com/docs/integrations/create-integration/short-lived-access-tokens
 */
export async function requestVercelInstallationToken(
  installationId: string,
): Promise<VercelTokenResult> {
  return requestVercelToken("installation token", {
    grant_type: "client_credentials",
    installation_id: installationId,
  });
}

async function requestVercelToken(
  label: string,
  fields: Record<string, string>,
): Promise<VercelTokenResult> {
  const cfg = getVercelOAuthConfig();

  const form = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    ...fields,
  });

  const res = await fetch(VERCEL_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    signal: AbortSignal.timeout(INTEGRATION_FETCH_TIMEOUT_MS),
  });

  if (!res.ok) {
    // oxlint-disable-next-line alfred/no-swallowed-catch -- an unreadable error body only drops detail; the thrown error keeps the status
    const body = await res.text().catch(() => "");
    throw new Error(`[vercel.oauth] ${label} ${res.status} :: ${body.slice(0, 300)}`);
  }

  const parsed = tokenResponseSchema.safeParse(await res.json());

  if (!parsed.success) {
    throw new Error(`[vercel.oauth] ${label} returned an unexpected shape`);
  }

  const json = parsed.data;

  return {
    accessToken: json.access_token,
    tokenType: json.token_type ?? "Bearer",
    expiresAt: json.expires_in == null ? null : new Date(Date.now() + json.expires_in * 1_000),
    installationId: json.installation_id ?? null,
    userId: json.user_id ?? null,
    teamId: json.team_id ?? null,
  };
}
