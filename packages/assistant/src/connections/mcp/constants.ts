/** Built-in MCP issuer and endpoint hrefs. */

export const GITHUB_MCP_ISSUER = "https://github.com/" as const;

/**
 * GitHub's read-only MCP path (ADR-0094). The `repo` scope grants writes too;
 * this path withholds them (2026-09-03: `/mcp` 47 tools, `/mcp/readonly` 28, all read-only).
 * This is the canonical resource: changing it needs a data migration, like `0112_retarget_github_mcp_readonly.sql`.
 */
export const GITHUB_MCP_ENDPOINT_HREF = "https://api.githubcopilot.com/mcp/readonly" as const;

/** Linear MCP. Dynamic registration; scopes `read`, `write`, `openid`, `email` (2026-09-12). */
export const LINEAR_MCP_ENDPOINT_HREF = "https://mcp.linear.app/mcp" as const;

/**
 * Linear's read-only MCP resource (ADR-0130 decision 9). The `read write` grant of
 * {@link LINEAR_MCP_ENDPOINT_HREF} opens it too (probe 2026-11-21: 38 tools, all `readOnlyHint`).
 * Not a connection endpoint: the Linear connection routes its reads here.
 */
export const LINEAR_MCP_READ_ENDPOINT_HREF = "https://mcp.linear.app/mcp/readonly" as const;

/** Notion MCP. Dynamic registration; one scope, `default` (2026-09-12). */
export const NOTION_MCP_ENDPOINT_HREF = "https://mcp.notion.com/mcp" as const;

/** Sentry MCP. Dynamic registration; four scopes (2026-09-12). */
export const SENTRY_MCP_ENDPOINT_HREF = "https://mcp.sentry.dev/mcp" as const;

/** Cloudflare's API MCP server. Not a built-in: the owner adds it. */
const CLOUDFLARE_MCP_ENDPOINT_HREF = "https://mcp.cloudflare.com/mcp";

/**
 * Servers that end each sign-in a fixed number of days after the consent, whatever the use. A
 * refresh does not extend it, so no keep-alive can. A refused refresh reads the same for an expiry
 * and a revocation (`invalid_grant`), so a server is listed only when its own source states the
 * limit. Both set `refreshTokenTTL` to 30 days (read 2026-12-31):
 * - https://github.com/getsentry/sentry-mcp/blob/1932f23a9ae973a062a5be78f19c0f3d147c4422/packages/mcp-cloudflare/src/server/index.ts#L466
 * - https://github.com/cloudflare/mcp/blob/616f5db/src/index.ts#L64
 */
export const MCP_SIGN_IN_LIMIT_DAYS: ReadonlyMap<string, number> = new Map([
  [SENTRY_MCP_ENDPOINT_HREF, 30],
  [CLOUDFLARE_MCP_ENDPOINT_HREF, 30],
]);

/**
 * Polylane MCP. Dynamic registration; no `scopes_supported` (2026-09-12).
 * One read-write resource, so ADR-0088 approvals guard its write tools.
 */
export const POLYLANE_MCP_ENDPOINT_HREF = "https://mcp.polylane.com/mcp" as const;

/**
 * ClickUp MCP. Dynamic registration; scopes `read`, `write` (2026-11-10).
 * Its registration accepts a hosted callback. It grants `authorization_code` only, so no refresh token.
 */
export const CLICKUP_MCP_ENDPOINT_HREF = "https://mcp.clickup.com/mcp" as const;

/**
 * Google Workspace MCP servers (Developer Preview, 2026-11-13). Stateless. No dynamic
 * registration: each request borrows the Google credential's token (ADR-0126).
 */
export const GOOGLE_GMAIL_MCP_ENDPOINT_HREF = "https://gmailmcp.googleapis.com/mcp/v1" as const;

export const GOOGLE_CALENDAR_MCP_ENDPOINT_HREF =
  "https://calendarmcp.googleapis.com/mcp/v1" as const;

export const GOOGLE_DRIVE_MCP_ENDPOINT_HREF = "https://drivemcp.googleapis.com/mcp/v1" as const;

export const GOOGLE_DOCS_MCP_ENDPOINT_HREF = "https://docsmcp.googleapis.com/mcp/v1" as const;

export const GOOGLE_SHEETS_MCP_ENDPOINT_HREF = "https://sheetsmcp.googleapis.com/mcp/v1" as const;

export const GOOGLE_SLIDES_MCP_ENDPOINT_HREF = "https://slidesmcp.googleapis.com/mcp/v1" as const;

/** Railway MCP. Dynamic registration at `backboard.railway.com` (2026-09-20). */
export const RAILWAY_MCP_ENDPOINT_HREF = "https://mcp.railway.com/mcp" as const;

/**
 * Railway's issuer as stored. Discovery omits the trailing `/`; the stored form has it.
 * The verified pull refuses any other stored issuer.
 */
export const RAILWAY_MCP_STORED_ISSUER = "https://backboard.railway.com/" as const;

/**
 * The Railway MCP tools that Alfred's own code calls by name: the verified pull's reads
 * (`verified-pull/railway.ts`). The registry declares them, so admission fails the catalog when
 * it leaves one out.
 */
export const RAILWAY_MCP_CODE_CALLED_TOOLS = [
  "list-projects",
  "list-services",
  "list-deployments",
] as const;

/** The GitHub MCP tool that the merged-pull read calls by name (`verified-pull/github.ts`). */
export const GITHUB_MCP_CODE_CALLED_TOOLS = ["search_pull_requests"] as const;

/**
 * `auth_server_identity` before the first authorize. Non-null, because
 * `resolveMcpClientAuth` reads non-null as "this connection uses OAuth".
 */
export const MCP_OAUTH_PENDING_IDENTITY = "oauth:pending" as const;
