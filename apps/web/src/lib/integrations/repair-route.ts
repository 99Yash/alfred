import { OAUTH_RETURN_TO_PARAM, type RepairRoute } from "@alfred/contracts/oauth-return";
import { API_URL } from "~/lib/eden";

export {
  accountRepairRoute,
  googleAccountRepairRoute,
  type RepairRoute,
} from "@alfred/contracts/oauth-return";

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
