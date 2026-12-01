# Auth

`packages/auth/src/index.ts` exports `auth()` — the full Better Auth instance with Google as the sole social provider and the email allowlist hook. The root app mounts its handler. Google is the only sign-in method; there is no email/OTP path.

The mount denies by default (#1916). It forwards a request to `auth().handler` only when the method and the normalized path match a row of `BETTER_AUTH_HTTP_ROUTES` in `packages/http/src/better-auth-routes.ts`, and it answers 404 for all other requests. Thus `/get-access-token`, `/refresh-token`, and the other endpoints that the app does not use are closed, and a new endpoint after a Better Auth upgrade stays closed until you add a row with its caller. `disabledPaths` in `auth()` also closes the three Google-token endpoints for a direct `auth().handler(request)` call.

The allowlist rejects any signup whose email is not in `ALFRED_ALLOWED_EMAIL` — a comma-separated list parsed (in `packages/env`) into a normalized, lowercased array (a single email is still valid). It throws, which Better Auth converts to a 422. The hook runs for Google signups too — only an allowlisted Google account can sign in.

In Alfred route handlers, call `getSessionCached(request)` from `packages/http/src/middleware/session-cache.ts` to reuse the short request/token cache. Better Auth's mounted routes use their own session reader; the security policy does not depend on this cache.

No response gives a script the session `token`, which is the value behind the HttpOnly cookie (#1867). The root app overrides `GET` and `POST /api/auth/get-session` and `GET /api/auth/list-sessions`, and parses each result through the schemas in `@alfred/contracts/auth-session`. A request for these paths with a different case, a doubled slash, or an encoded character reaches the mount, and the mount answers 404. A row of the session list has no token, so the SPA cannot use `/api/auth/revoke-session` with it.

## Session lifetime

`packages/auth/src/session-policy.ts` holds the `session` block that `auth()` takes (#454). Before it, Alfred set no block, so Better Auth's defaults applied and nothing recorded a decision. Three of the four numbers restate a default. The fourth is new.

| Number       | Value   | What it does                                                                |
| ------------ | ------- | --------------------------------------------------------------------------- |
| `expiresIn`  | 7 days  | The idle window. Leave Alfred alone this long and the cookie dies.          |
| `updateAge`  | 1 day   | The slide step. Better Auth pushes `expires_at` forward at most this often. |
| `freshAge`   | 1 day   | How long after sign-in Better Auth still calls the session "fresh".         |
| absolute cap | 30 days | The hard ceiling, measured from sign-in. No amount of use extends it.       |

The slide makes the real idle window 6 to 7 days, not exactly 7. Better Auth rewrites `expires_at` to "now + 7 days" only when the row was last rewritten at least one day ago.

**The absolute cap is Alfred's own code, not a Better Auth option.** Better Auth slides `expires_at` forward for ever and offers no total bound. `authSessionPolicy()` owns the missing rule in `@alfred/auth`: its `databaseHooks.session.update.before` hook clamps each proposed slide to the earlier of the 7-day idle deadline and `session.created_at + 30 days`. Its path-independent `hooks.before` guard denies every request at or after the cap. Before the cap, the same guard normalizes a legacy row whose stored expiry exceeds the cap, so the endpoint's normal read returns a native `expires_at` that no downstream cache can extend. If that normalization fails, admission fails closed. For an over-age row, the guard attempts to delete only the row named by the verified token. Better Auth can skip that deletion if its pre-delete snapshot fails, so request admission does not depend on successful cleanup. Better Auth's normal persisted-expiry check then applies the stored deadline to Alfred routes and every mounted Better Auth route, including account-token routes. No route list or HTTP-owned age check is required. `session.created_at` is the origin, and no refresh path writes it — the slide touches `expires_at` and `updated_at` only.

The stronger boundary has two accepted costs. An authenticated Better Auth request performs one guard read before the endpoint's own session read. From about day 24 through day 30, Better Auth's update heuristic can also request another slide on each use because the clamped expiry no longer moves. That can produce one bounded session-row write per request during the final week. Alfred operates for one user, so these costs are acceptable.

**There is no freshness gate in front of Alfred's write tools, and that is a decision.** Better Auth measures `freshAge` from `session.created_at`, which no refresh moves, so a session can never become fresh again — only a new sign-in is fresh. Google is the sole sign-in path, so the gate could only ever be satisfied by a full OAuth round trip. Worse, the largest blast radius is the wrong side of the gate: briefings, triage, and every autonomous write run from the job queue with no session at all. The gate would add friction to chat and miss the background agent. Revisit it only together with a second sign-in path.

`freshAge` still controls Better Auth routes. In Better Auth 1.6.26, freshSessionMiddleware protects `/list-sessions` and `/unlink-account`. These routes refuse a session when its age from `session.created_at` reaches one day. `/delete-user` does not use this middleware; it has a separate age check that runs only for some request paths. `/revoke-sessions` and `/revoke-other-sessions` have no age check. Thus, the Settings control below works from a session of any age, and it shows no device count next to it.

### Sign out everywhere

Settings holds a "Sign out everywhere else" control (`apps/web/src/routes/-settings/user-section.tsx`). It calls Better Auth's `revokeOtherSessions()`, which attempts to delete every live session on the account except the caller's own.

The missing freshness check has two sides. A real user can recover from an old session without completing another Google sign-in. But a thief with a valid stolen cookie can also revoke every other session, sign the real user out elsewhere, and keep the stolen session active because the caller's session is the one row this operation preserves. The control and toast say "everywhere else" for this reason; they do not claim to end the caller's session.

The 10-second session cache (`packages/http/src/middleware/session-cache.ts`) would otherwise delay that revocation. The cache is keyed by token, and this control revokes tokens the request does not carry, so `invalidateSessionToken` cannot reach them. The root app therefore clears the whole cache after every successful `POST` that the mount forwards. This rule also covers a new Better Auth mutation when it gets an allowlist row, with no second list to edit. Alfred has one user, so dropping the map costs one extra database read per live token. A positive cache entry is also bounded by the session row's own `expires_at`, so the cache cannot extend Better Auth's deadline.

Two limits remain. There is no cross-process invalidation, so another API process can continue to use its local cache after revocation. A settled entry normally expires within 10 seconds, but a read that is already in flight on that process can resolve after revocation and then populate its cache. That can extend the delay beyond the normal cache lifetime. `/sign-out` keeps its narrow pre-dispatch `invalidateSessionToken` call because it revokes the caller's own token, which the request carries; a successful response also gets the general post-dispatch clear.

### Cookie prefix

The session cookie carries the `__Secure-` name prefix in production: `__Secure-better-auth.session_token`. Better Auth adds it whenever secure cookies are on. `authCookiePolicy()` owns both `advanced.useSecureCookies` and `defaultCookieAttributes`, so the cookie name, `secure` attribute, and cross-site `sameSite` setting change together from the validated server environment. Production uses `None+Secure`; local development and tests use `Lax` without `secure` so HTTP localhost sign-in works.

`__Host-` is stronger and is not reachable. Better Auth never writes it, and its cookie reader looks for `__Secure-<name>` or the bare name only. A `__Host-` name forced through `advanced.cookies` would be a cookie Better Auth itself could no longer read.

## Rate limiting

`auth()` takes the `rateLimit` block from `packages/auth/src/rate-limit.ts` (#458). It is on in production only, and it counts in Redis rather than in the API process, so a restart or a second replica cannot reset the counter.

Three things about it are load-bearing.

- **Per-endpoint limits are Better Auth's own.** `/sign-in`, `/sign-up`, `/change-password` and `/change-email` are 3 requests per 10s; the password-reset and verification-email paths are 3 per 60s. A `customRules` entry for a path REPLACES that stricter rule, so the block declares none.
- **A Redis outage degrades, it does not disable.** Each counter falls back to a per-process `Map` and logs one warning per request. That is the limiter Better Auth would run on its own — the limit never lifts, and an outage never locks the only user out of the sign-in path.
- **`advanced.ipAddress.trustedProxies` decides the bucket.** Without it, Better Auth trusts a single-value `x-forwarded-for` only, and every request carrying its own header shares one bucket. The list holds the private ranges that Railway's edge uses. It is correct only while the API is reachable through that edge alone.

## Multi-user ceiling

The allowlist is the only code that keeps Alfred single-user, but removing it is not enough to serve more users. Sign-in uses the same Google OAuth client as the integrations, and that client requests restricted scopes (`gmail.modify`, full `drive`). A published app past Google's personal-use allowance and the 100-user cap of an unverified app needs a verified production app and a CASA security assessment, renewed at least every 12 months. [ADR-0044](../decisions/ADR-0044-google-oauth-posture-multi-tenant-capable.md) records the facts and the sources. Adding magic link or passkey also reopens account linking; see [ADR-0009](../decisions/ADR-0009-auth-better-auth-magic-link-passkey-allowlist.md).

## GCP setup

`GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` are the same OAuth client used by the Gmail/Calendar integration flow at `/api/integrations/google/callback`. Better Auth derives its own callback URL: `${BETTER_AUTH_URL}/api/auth/callback/google`. Both URIs must be listed in the OAuth client's authorized redirect URIs in GCP Console. Calendar additionally requires the Google Calendar API to be enabled in the GCP project.

### The Google Workspace MCP servers

The six Google Workspace MCP servers (Gmail, Calendar, Drive, Docs, Sheets, Slides) borrow the token of this same client (ADR-0126). Their `mcp_connections` rows hold no grant. Each request reads the access token of the user's oldest Google credential row, and `getGoogleMcpAccessToken` refreshes it through the Google credential code. Thus:

- Add no redirect URI for them. Google has no dynamic registration, and the servers use no consent of their own.
- The GCP project must stay in the Workspace Developer Preview. The servers are pre-GA.
- A Google reconnect repairs them. Their repair doors send the user to `/api/integrations/google/connect`. The Google callback and the Google disconnect call `syncGoogleWorkspaceConnections`, which connects or disconnects the six rows.
- The grant must hold the scopes of the tools: `gmail.modify`, `calendar.events`, `drive`, `documents`, `spreadsheets`, and `presentations`. The full Google grant (ADR-0044) holds them.

## GitHub setup

**GitHub App** (ADR-0052, migrated from the classic OAuth App 2026-06-08). Auth in `packages/integrations/src/github/app.ts`:

- **App JWT** — `jose` signs an RS256 token with `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY`. GitHub issues a PKCS#1 key, so we use Node's `createPrivateKey` (jose's `importPKCS8` rejects PKCS#1).
- **Installation token** — `getInstallationToken(installationId)` (in `app.ts`) mints a ~1h token from the JWT. Cached in-process. `getInstallationTokenForUser(userId)` (in `github/credentials.ts`) resolves the active credential's `installation_id` first. Only background REST reads use it: the loop verifier's pull request read (`getPullRequests`, ADR-0120). The model has no GitHub REST tool. It reads GitHub through the GitHub MCP built-in only (ADR-0125).
- **User-to-server OAuth** — `GITHUB_APP_CLIENT_ID` / `GITHUB_APP_CLIENT_SECRET` identify the user (`exchangeUserCode`). The grant goes to the GitHub MCP connection (`adoptGithubAppGrant`), which is the only holder of the access token and the refresh token. GitHub rotates the refresh token on each use (ADR-0093, amended 2026-11-12). A connect writes no GitHub token to the `integration_credentials` row: `upsertGithubCredential` writes a placeholder value and `expiresAt: null` (ADR-0125). A row from before ADR-0125 keeps its sealed access token until the next connect. No code reads that token, but it can still work: a recent token has not expired, and an App with token expiry turned off issues tokens that do not expire.
- **Connect** — the user sees one GitHub screen. `/connect` asks GitHub, not the Alfred rows, if the App is installed, because an Alfred disconnect keeps the App installed. `hasPersonalInstallation` reads `GET /app/installations` with the App JWT and looks for an account with `type` `User`. Alfred has one user and the App belongs to that user, so a personal installation is the user's.
  - **No personal installation:** `/connect` sends the user to the install screen (`buildInstallUrl`, from `GITHUB_APP_SLUG`). The App has `request_oauth_on_install`, so this one screen installs the App and authorizes the user. It returns with a `code` and an `installation_id`.
  - **A personal installation:** `/connect` sends the user to the App user authorization (`buildUserAuthorizeUrl`). GitHub shows one screen, or no screen if the user authorized the App before. The install screen is not safe here, because it never returns for an installed App.
  - **The check fails:** `/connect` uses the user authorization, because it always returns. If the App is not installed, the callback then sends the user to the install screen, so the user sees two screens.

  The callback then does one of these:
  - **With a `code`:** the callback exchanges the code. If the query has an `installation_id`, the callback makes sure that the user can access that installation. If not, `findUserInstallation` finds the App installation on the user's own account. It never picks an org installation. If it finds no installation, the callback sends the user to the install screen, which returns with a `code` and an `installation_id`.
  - **With a `code` and no `installation_id`:** the callback keeps the installation that this GitHub account stored before, if the user can still reach it. Only the install screen, which sends an explicit `installation_id`, switches it. This keeps an org installation, so org webhooks keep their owner.
  - **With no `code`** (`setup_action=update`): the callback reads the installation with the App JWT. It then sends the user to `/api/integrations/github/connect`, which authorizes the user. The App is already authorized, so GitHub shows no screen, and that grant opens the GitHub MCP. During onboarding, the callback sends the user back to onboarding step 2 instead.
  - **With an `error`** (for example `access_denied`): the callback sends the user back to the integrations page, or to onboarding step 2 during onboarding. The page shows the error.
  - **With no `state`:** an install from GitHub's own page has no Alfred user. The callback sends the user to the integrations page and stores nothing.

  The callback stores the `installation_id` on `integration_credentials`.
- **Callback URLs** — the App's **first** callback URL must be the GitHub integration callback in each environment: `${BETTER_AUTH_URL}/api/integrations/github/callback` (prod) and `http://localhost:3001/api/integrations/github/callback` (local).
  - Why first: with `request_oauth_on_install`, GitHub sends the authorization of an install to the first callback URL in the list. Another route there (for example `/api/integrations/mcp/callback`) would refuse it, because that route expects its own authorization attempt.
  - Since 2026-11-13 every GitHub MCP connect door goes to `/api/integrations/github/connect` (ADR-0093 amendment 2026-11-13), so no GitHub authorization uses `/api/integrations/mcp/callback`. If the App still lists that URL, keep it after the GitHub callback, or remove it.
  - After a change to this list, do a fresh install on that App and make sure that the callback lands on `/integrations?github_connected=…`.
- **Webhooks** — the hook URL is the **prod server domain only** (`https://<server>/webhooks/inbound/github`; the App still points at the legacy alias `/webhooks/github`, which runs the same path). localhost can't receive deliveries. The `github` descriptor in `packages/assistant/src/connections/ingress/github.ts` calls `verifyWebhookSignature`, which checks `X-Hub-Signature-256` (`GITHUB_WEBHOOK_SECRET`) over the raw body before any parse. A verified delivery becomes one `event_receipts` row keyed by the sha256 of the signed body (`sha256:<hex>`), not by the unsigned `X-GitHub-Delivery` header (#1875). A body whose shape does not match its `X-GitHub-Event` kind is dropped. A queued `ingress.deliver` job publishes `github.<event>` on the trigger bus, and the `github-activity-fold` consumer runs the object-state reducer over the body. The body is stored one time, in the receipt's `documents` row (`raw`), not on the receipt. The `github-activity-record` consumer reduces that document into the activity record (ADR-0118), and the briefing reads the record, not the receipt.

**Registering the App (one-time, manifest flow).** Easiest path — `POST` a manifest to `https://github.com/settings/apps/new` (App name must be globally unique; we used "Alfred 99Yash"), click "Create GitHub App", then exchange the returned one-time `code` at `POST https://api.github.com/app-manifests/{code}/conversions`. The conversion response carries everything: `id`, `slug`, `client_id`, `client_secret`, `webhook_secret`, and the `pem`. Set those as the seven `GITHUB_APP_*` / `GITHUB_WEBHOOK_SECRET` env vars locally (`apps/server/.env`) and on Railway (server service). Store the PEM with newlines escaped as `\n` on one line — callers un-escape via `.replace(/\\n/g, "\n")`.

The UI's "Connect" tile derives `status: "connected"` from the presence of an active GitHub `integration_credentials` row.
