/**
 * The Better Auth HTTP surface (#1916). The mount forwards a request only when its method and
 * normalized path match a row here, and answers 404 for all other requests. Better Auth serves
 * many more endpoints, for example `/get-access-token`, which returns the owner's Google token.
 * After a Better Auth upgrade, a new endpoint stays closed until someone adds a row.
 */

type BetterAuthMethod = "GET" | "POST";

interface BetterAuthRoute {
  readonly method: BetterAuthMethod;
  /** The path below the base path, as Better Auth declares it. */
  readonly path: `/${string}`;
  /** Which caller needs it. Add a row only with a real caller. */
  readonly reason: string;
}

/** `BETTER_AUTH_URL` has no path, so Better Auth uses its default base path. */
const BETTER_AUTH_BASE_PATH = "/api/auth";

/**
 * The root app overrides `get-session` and `list-sessions` before the mount, so they have no row.
 * `useSession` calls only `get-session`.
 */
const BETTER_AUTH_HTTP_ROUTES = [
  {
    method: "POST",
    path: "/sign-in/social",
    reason: "`authClient.signIn.social` on the login page starts the Google OAuth flow",
  },
  {
    method: "GET",
    path: "/callback/google",
    reason: "Google returns the browser here; Google sets no `response_mode`, so only GET",
  },
  {
    method: "POST",
    path: "/sign-out",
    reason: "`authClient.signOut` in the sidebar and in Settings",
  },
  {
    method: "POST",
    path: "/revoke-other-sessions",
    reason: "`authClient.revokeOtherSessions` in Settings (sign out everywhere else)",
  },
  {
    method: "GET",
    path: "/error",
    reason: "a failed OAuth callback redirects here, because no `onAPIError.errorURL` is set",
  },
] as const satisfies readonly BetterAuthRoute[];

/** `string`, so a request with any method can ask; only a row's method can match. */
const ALLOWED_ROUTE_KEYS: ReadonlySet<string> = new Set(
  BETTER_AUTH_HTTP_ROUTES.map(({ method, path }) => `${method} ${path}`),
);

/**
 * The path below the base path, or `undefined` outside it. This is `normalizePathname` from
 * `@better-auth/core/utils/url` (1.7.27): the URL parser resolves dot segments, then trailing
 * slashes go. It does not decode or fold case, and Better Auth's router does not either. So a
 * `%2D`, a `//`, or a different case cannot equal a row and also reach a Better Auth endpoint.
 */
function betterAuthPath(url: string): string | undefined {
  const pathname = new URL(url).pathname.replace(/\/+$/, "");

  if (!pathname.startsWith(`${BETTER_AUTH_BASE_PATH}/`)) return undefined;

  return pathname.slice(BETTER_AUTH_BASE_PATH.length);
}

/** True only for a request that `BETTER_AUTH_HTTP_ROUTES` holds. */
export function isAllowedBetterAuthRequest(request: Request): boolean {
  const path = betterAuthPath(request.url);

  return path !== undefined && ALLOWED_ROUTE_KEYS.has(`${request.method} ${path}`);
}
