# Auth

`packages/auth/src/index.ts` builds the Better Auth instance. `packages/http/src/better-auth-routes.ts` lists the only Better Auth routes that the mount forwards.

## Session lifetime

`packages/auth/src/session-policy.ts` holds the numbers. The 30-day absolute cap is Alfred's own code (`authSessionPolicy`), because Better Auth slides `expires_at` forward for ever and has no total bound. `session.created_at` is the origin of the cap. No refresh path writes it.

The cap has two accepted costs. An authenticated Better Auth request does one guard read before the endpoint's own session read. In the final week, Better Auth can request a slide on each use, because the clamped expiry no longer moves. Alfred has one user, so these costs are acceptable.

**There is no freshness gate in front of Alfred's write tools, and that is a decision.** Better Auth measures `freshAge` from `session.created_at`, which no refresh moves, so only a new sign-in is fresh. Google is the sole sign-in path, so the gate needs a full OAuth round trip. Also, briefings, triage, and every autonomous write run from the job queue with no session. The gate would add friction to chat and miss the background agent. Revisit it only together with a second sign-in path.

`freshAge` still controls some Better Auth routes. In Better Auth 1.7.27, the fresh-session middleware protects `/list-sessions` and `/unlink-account`. `/delete-user` checks the age only when the request has no password. `/revoke-sessions` and `/revoke-other-sessions` have no age check. Thus the Settings control below works from a session of any age.

### Sign out everywhere

Settings holds a "Sign out everywhere else" control, which calls Better Auth's `revokeOtherSessions()`. A thief with a valid stolen cookie can also use it: the thief signs the real user out elsewhere and keeps the stolen session. The control and toast say "everywhere else" for this reason. They do not claim to end the caller's session.

The session cache in `packages/http/src/middleware/session-cache.ts` is keyed by token. This control revokes tokens that the request does not carry, so the root app clears the whole cache after every successful `POST` that the mount forwards. There is no cross-process invalidation. Another API process can use its local cache after a revocation, and a read in flight can fill the cache after the revocation.

### Cookie prefix

`__Host-` is not reachable. Better Auth never writes it, and its cookie reader looks only for `__Secure-<name>` or the bare name. Do not force a `__Host-` name through `advanced.cookies`: Better Auth could not read that cookie.

## Rate limiting

- **Per-endpoint limits are Better Auth's own.** `/sign-in`, `/sign-up`, `/change-password` and `/change-email` are 3 requests per 10s; the password-reset and verification-email paths are 3 per 60s. A `customRules` entry for a path REPLACES that stricter rule, so the block declares none.
- **`advanced.ipAddress.trustedProxies` decides the bucket.** The list holds the private ranges that Railway's edge uses. It is correct only while the API is reachable through that edge alone. If the API gets another path, derive the list again.

## Multi-user ceiling

The allowlist is the only code that keeps Alfred single-user, but removing it is not enough to serve more users. Sign-in uses the same Google OAuth client as the integrations, and that client requests restricted scopes (`gmail.modify`, full `drive`). A published app past Google's personal-use allowance and the 100-user cap of an unverified app needs a verified production app and a CASA security assessment, renewed at least every 12 months. [ADR-0044](../decisions/ADR-0044-google-oauth-posture-multi-tenant-capable.md) records the facts and the sources. Adding magic link or passkey also reopens account linking; see [ADR-0009](../decisions/ADR-0009-auth-better-auth-magic-link-passkey-allowlist.md).

## GCP setup

`GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` are the same OAuth client used by the Gmail/Calendar integration flow at `/api/integrations/google/callback`. Better Auth derives its own callback URL: `${BETTER_AUTH_URL}/api/auth/callback/google`. Both URIs must be listed in the OAuth client's authorized redirect URIs in GCP Console. Calendar additionally requires the Google Calendar API to be enabled in the GCP project.

The six Google Workspace MCP servers borrow the token of this same client (ADR-0126). Add no redirect URI for them: Google has no dynamic registration, and the servers use no consent of their own. The servers are pre-GA, so the GCP project must stay in the Workspace Developer Preview.

## GitHub setup

- **Callback URLs** — the App's **first** callback URL must be the GitHub integration callback in each environment: `${BETTER_AUTH_URL}/api/integrations/github/callback` (prod) and `http://localhost:3001/api/integrations/github/callback` (local).
  - Why first: with `request_oauth_on_install`, GitHub sends the authorization of an install to the first callback URL in the list. Another route there (for example `/api/integrations/mcp/callback`) would refuse it, because that route expects its own authorization attempt.
  - No GitHub authorization uses `/api/integrations/mcp/callback` (ADR-0093 amendment 2026-11-13). If the App still lists that URL, keep it after the GitHub callback, or remove it.
  - After a change to this list, do a fresh install on that App and make sure that the callback lands on `/integrations?github_connected=…`.
- **Webhooks** — the hook URL is the **prod server domain only**. localhost cannot receive deliveries. The App still points at the legacy alias `/webhooks/github`.

**Registering the App (one-time, manifest flow).** Easiest path — `POST` a manifest to `https://github.com/settings/apps/new` (App name must be globally unique; we used "Alfred 99Yash"), click "Create GitHub App", then exchange the returned one-time `code` at `POST https://api.github.com/app-manifests/{code}/conversions`. The conversion response carries everything: `id`, `slug`, `client_id`, `client_secret`, `webhook_secret`, and the `pem`. Set those as the seven `GITHUB_APP_*` / `GITHUB_WEBHOOK_SECRET` env vars locally (`apps/server/.env`) and on Railway (server service). Store the PEM with newlines escaped as `\n` on one line — callers un-escape via `.replace(/\\n/g, "\n")`.
