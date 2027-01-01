import { redacted, type Redacted } from "@alfred/contracts";
import { logger } from "@alfred/logging";

import type { ActiveBearerCredential } from "../shared/credentials";
import { readVercelInstallationId } from "./credential";
import { requestVercelInstallationToken } from "./oauth";

/**
 * The token of each Vercel API call (Vercel ends the use of long-lived tokens for this integration
 * on 2027-01-15). A token lives for an hour and is a copy of nothing that Alfred must keep, so it
 * stays in this process and never goes in the database.
 */

/** Ask for a new token when less than this remains. Vercel recommends "a few minutes". */
const RENEW_BEFORE_MS = 5 * 60_000;

/** After a failed request, use the token at hand for this long before the next request. */
const RETRY_AFTER_MS = 5 * 60_000;

interface HeldToken {
  readonly token: Redacted<string>;
  readonly renewAt: number;
  /** `null`: the stored token has no expiry. */
  readonly expiresAt: number | null;
}

const held = new Map<string, HeldToken>();

/** One open request for each installation, so parallel calls share its token. */
const requests = new Map<string, Promise<HeldToken>>();

/**
 * A short-lived token for the installation of `credential`, from the cache or from Vercel. When
 * the request fails, the last token that still works, or the stored long-lived token, serves the
 * call. Remove that fallback after the owner turns on "Expire Long-Lived Access Tokens". A row with no
 * installation id has only its stored token.
 */
export async function vercelAccessToken(
  credential: Pick<ActiveBearerCredential, "accessToken" | "expiresAt" | "metadata">,
): Promise<Redacted<string>> {
  const installationId = readVercelInstallationId(credential.metadata);

  if (installationId === null) return redacted(credential.accessToken);
  const current = held.get(installationId);

  if (current !== undefined && Date.now() < current.renewAt) return current.token;

  let request = requests.get(installationId);

  if (request === undefined) {
    request = renew(installationId, credential).finally(() => requests.delete(installationId));
    requests.set(installationId, request);
  }

  return (await request).token;
}

async function renew(
  installationId: string,
  credential: Pick<ActiveBearerCredential, "accessToken" | "expiresAt">,
): Promise<HeldToken> {
  let next: HeldToken;

  try {
    const issued = await requestVercelInstallationToken(installationId);
    const expiresAt = issued.expiresAt?.getTime() ?? null;

    next = {
      token: redacted(issued.accessToken),
      expiresAt,
      renewAt: (expiresAt ?? Date.now()) - RENEW_BEFORE_MS,
    };
  } catch (err) {
    const fallback = [
      held.get(installationId),
      {
        token: redacted(credential.accessToken),
        expiresAt: credential.expiresAt?.getTime() ?? null,
      },
    ].find((token) => token && (token.expiresAt === null || token.expiresAt > Date.now()));

    if (fallback === undefined) throw err;

    logger.warn(
      { err, installationId, longLived: fallback.expiresAt === null },
      "[vercel.token] no new short-lived token, so the last token serves the call",
    );

    next = {
      ...fallback,
      renewAt: Math.min(Date.now() + RETRY_AFTER_MS, fallback.expiresAt ?? Infinity),
    };
  }

  held.set(installationId, next);

  return next;
}
