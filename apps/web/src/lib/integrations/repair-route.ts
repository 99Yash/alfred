import { assertNever, integrationRoutePrefix, type GoogleAccountTarget } from "@alfred/contracts";
import type { AccountRepairTarget } from "@alfred/contracts/app-errors";
import {
  OAUTH_EXPECTED_ACCOUNT_PARAM,
  OAUTH_LOGIN_HINT_PARAM,
  OAUTH_RETURN_TO_PARAM,
} from "@alfred/contracts/oauth-return";
import { API_URL } from "~/lib/eden";

/** A repair route on the API origin. {@link repairUrl} adds the return path when the user clicks. */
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

/**
 * The repair URL with this page as its return path (ADR-0138 amendment, decision 5). Call it on
 * the click: the consent opens in its own tab, and if the browser blocks the tab, this tab goes,
 * and the callback brings it back to the same page. The server removes the outcome of an earlier
 * callback from the path, so a retry shows only its own outcome.
 */
export function repairUrl(route: RepairRoute): string {
  const params = new URLSearchParams(route.query);
  params.set(OAUTH_RETURN_TO_PARAM, `${window.location.pathname}${window.location.search}`);

  return `${API_URL}${route.path}?${params.toString()}`;
}
