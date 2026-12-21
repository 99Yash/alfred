import { z } from "zod";
import { assertNever } from "./errors";
import { integrationRoutePrefix } from "./integrations";
import type { AccountRepairTarget } from "./app-errors/repair";
import type { GoogleAccountTarget } from "./integration-status";

/**
 * The connect-route query key for the web path that the callback returns to. A repair offer sends
 * its chat thread here, so the repair ends on the same thread (ADR-0138 amendment, decision 5).
 */
export const OAUTH_RETURN_TO_PARAM = "returnTo";

/** The Google connect-route query key for the address that the consent screen must sign in. */
export const OAUTH_LOGIN_HINT_PARAM = "loginHint";

/**
 * The connect-route query key for the account that a repair must sign in (the Google OpenID `sub`,
 * which is the row's `accountId`). The signed state carries it, and the callback refuses another
 * account (ADR-0138 amendment 2026-12-07, decision 5).
 */
export const OAUTH_EXPECTED_ACCOUNT_PARAM = "accountId";

/** The longest return path. The query check and the schema share it. */
export const SAME_ORIGIN_PATH_MAX_LENGTH = 2000;

/**
 * A path on the web origin. It starts with one `/`. A browser reads `//host` and `/\host` as
 * another origin, so both are refused, and so is any backslash or control character. The parse
 * gives a `SameOriginPath`, so the handshake and the redirect take only a checked path.
 */
export const sameOriginPathSchema = z
  .string()
  .max(SAME_ORIGIN_PATH_MAX_LENGTH)
  .startsWith("/")
  // oxlint-disable-next-line no-control-regex -- the control range is the point of the check.
  .refine((value) => !/^\/[/\\]/.test(value) && !/[\\\u0000-\u001f\u007f]/.test(value), {
    message: "Not a same-origin path",
  })
  .brand<"SameOriginPath">();

export type SameOriginPath = z.infer<typeof sameOriginPathSchema>;

/** A repair route on the API origin. The caller can add a return path. */
export interface RepairRoute {
  path: string;
  query: Readonly<Record<string, string>>;
}

/**
 * The route that repairs one Google account (ADR-0138 amendment 2026-12-07, decision 5). Google
 * takes the address as its login hint, so the consent opens on that account. The account id
 * binds the repair: the callback refuses another account.
 */
export function googleAccountRepairRoute(target: GoogleAccountTarget): RepairRoute {
  return {
    path: `${integrationRoutePrefix(target.provider)}/connect`,
    query: {
      [OAUTH_LOGIN_HINT_PARAM]: target.address,
      [OAUTH_EXPECTED_ACCOUNT_PARAM]: target.accountId,
    },
  };
}

/**
 * The route that repairs one credential row. Only the Google connect route takes an account:
 * decision 5 binds a Google repair. The GitHub and Vercel consent screens take no account hint,
 * so the user picks the account there.
 */
export function accountRepairRoute(target: AccountRepairTarget): RepairRoute {
  switch (target.provider) {
    case "google":
      return googleAccountRepairRoute({ ...target, provider: target.provider });
    case "github":
    case "vercel":
      return { path: `${integrationRoutePrefix(target.provider)}/connect`, query: {} };
    default:
      return assertNever(target.provider, "credential provider");
  }
}
