import { enumGuard } from "./guards";

/**
 * The OAuth error codes that a failed provider callback can carry to the web app, as
 * `?<provider>_error=<code>` (RFC 6749 §4.1.2.1). `unknown` stands for any other value. The raw
 * provider value never goes into the redirect, so no link can put its own text on an Alfred page.
 */
const OAUTH_CALLBACK_ERROR_CODES = [
  "access_denied",
  "invalid_request",
  "unauthorized_client",
  "unsupported_response_type",
  "invalid_scope",
  "server_error",
  "temporarily_unavailable",
  // Alfred's own: the repair named one account and the user signed in with another. Nothing was
  // written (ADR-0138 amendment 2026-12-07, decision 5).
  "wrong_account",
  // Alfred's own: the provider sent a code, and the token exchange for it failed. Nothing was
  // written (ADR-0138 amendment 2026-12-07, decision 5).
  "exchange_failed",
  "unknown",
] as const;

export type OAuthCallbackErrorCode = (typeof OAUTH_CALLBACK_ERROR_CODES)[number];

const isOAuthCallbackErrorCode = enumGuard(OAUTH_CALLBACK_ERROR_CODES);

/** The query keys that carry a callback error. Each provider callback sends only its own key. */
export const OAUTH_CALLBACK_ERROR_PARAMS = [
  "google_error",
  "github_error",
  "vercel_error",
] as const;

/**
 * The query key for a GitHub connect whose grant did not open chat reads. Not a refusal: GitHub
 * is connected. The value is `auth_required` or `failed`.
 */
export const GITHUB_MCP_ERROR_PARAM = "github_mcp_error";

/**
 * Remove the outcome of an earlier callback from a return path, so a retry that starts on that
 * page shows only its own outcome (ADR-0138 amendment 2026-12-07, decision 5).
 */
export function withoutCallbackOutcome(params: URLSearchParams): void {
  for (const key of [...OAUTH_CALLBACK_ERROR_PARAMS, GITHUB_MCP_ERROR_PARAM]) params.delete(key);
}

/** The known code for a provider value, or `unknown`. Use it at both ends of the redirect. */
export function parseOAuthCallbackErrorCode(value: string): OAuthCallbackErrorCode {
  return isOAuthCallbackErrorCode(value) ? value : "unknown";
}
