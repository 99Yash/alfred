import { SdkError, SdkHttpError, UnauthorizedError } from "@modelcontextprotocol/client";
import {
  causeChain,
  enumGuard,
  sanitizeErrorMessage,
  summarizeBody,
  toMessage,
  type McpConnectionRepair,
  type McpConnectionStatus,
  type McpResultProvenance,
} from "@alfred/contracts";
import { hostedEndpointErrorFrom } from "../hosted-endpoint";

const MCP_CLIENT_ERROR_CODES = [
  "not_connected",
  "session_expired",
  "unsupported_protocol_version",
  "missing_tools_capability",
  "catalog_required",
  "catalog_stale",
  "descriptor_mismatch",
  "catalog_limit",
  "duplicate_tool",
  "invalid_schema",
  "write_tool",
  "unknown_tool",
  "invalid_arguments",
  "arguments_rejected",
  "invalid_output",
  "insufficient_scope",
  "authorization_required",
  "authorization_unavailable",
  "token_rejected",
  "admission_full",
  "rate_limited",
  // The connection is outside the servers that the run's integration allowlist admits.
  "outside_scope",
] as const;

export type McpClientErrorCode = (typeof MCP_CLIENT_ERROR_CODES)[number];

const isMcpClientErrorCode = enumGuard(MCP_CLIENT_ERROR_CODES);

/**
 * What repairs a connection that failed with each code (ADR-0100 amendment 2026-12-12). The
 * writers of `mcp_connections.last_error_code` record a failed open, a failed catalog refresh, a
 * failed consent, or an auth challenge from the server, so only those codes reach the row. A
 * reconnect lists the same catalog from the same server, so it cannot repair a catalog that
 * breaks a rule in Alfred's client: only a change to Alfred (or to the server) can. The other
 * codes that reach the row are auth, session, or transient faults, and a reconnect can repair
 * them. `catalog_required`, `unknown_tool`, `invalid_arguments`, `arguments_rejected`,
 * `invalid_output`, `descriptor_mismatch`, `admission_full`, and `outside_scope` are faults of
 * one call, and no writer stores them. They map to `reconnect`, the repair before the column
 * existed. `rate_limited` reaches the row from a failed open or a failed listing. The credential
 * is sound, so a reconnect cannot help. The limit clears with time, and the failed-row sweep tries
 * again.
 */
const MCP_ERROR_REPAIR = {
  not_connected: "reconnect",
  session_expired: "reconnect",
  unsupported_protocol_version: "none_by_user",
  missing_tools_capability: "none_by_user",
  catalog_required: "reconnect",
  catalog_stale: "reconnect",
  descriptor_mismatch: "reconnect",
  catalog_limit: "none_by_user",
  duplicate_tool: "none_by_user",
  invalid_schema: "none_by_user",
  write_tool: "none_by_user",
  unknown_tool: "reconnect",
  invalid_arguments: "reconnect",
  arguments_rejected: "reconnect",
  invalid_output: "reconnect",
  insufficient_scope: "reconnect",
  authorization_required: "reconnect",
  authorization_unavailable: "reconnect",
  token_rejected: "reconnect",
  admission_full: "reconnect",
  rate_limited: "none_by_user",
  outside_scope: "reconnect",
} as const satisfies Record<McpClientErrorCode, McpConnectionRepair>;

/**
 * The code of the first {@link McpClientError} in the cause chain, for
 * `mcp_connections.last_error_code`. Null for a fault with no code (a socket error, an SDK error).
 */
export function mcpErrorCode(err: unknown): McpClientErrorCode | null {
  for (const link of causeChain(err)) {
    if (link instanceof McpClientError) return link.code;
  }

  return null;
}

/**
 * The repair of a stored connection, for every surface that shows one. A saved sign-in that no
 * longer opens needs a new one, so it reads as `reconnect` whatever the last error was. Else only
 * a `failed` row can hold a fault that a reconnect cannot repair (`none_by_user`), and its
 * `last_error_code` decides. No code, or a code that this release does not know, reads as
 * `reconnect`: the repair before the column existed.
 */
export function mcpConnectionRepair(row: {
  status: McpConnectionStatus;
  lastErrorCode: string | null;
  credentialUnopenable: boolean;
}): McpConnectionRepair {
  const code = row.lastErrorCode;

  if (row.credentialUnopenable || row.status !== "failed") return "reconnect";

  if (code === null || !isMcpClientErrorCode(code)) return "reconnect";

  return MCP_ERROR_REPAIR[code];
}

/**
 * Codes that prove the call never reached the remote tool, so a retry is safe.
 * `insufficient_scope` is a 403 before the tool ran. `authorization_unavailable` is a
 * failed token refresh, which runs before any request. A code missing here counts as possibly
 * delivered, which over-blocks instead of re-sending. `rate_limited` is missing on purpose: the
 * tool can apply one step and then meet a limit, and a 429 makes no promise about effects
 * (RFC 6585 section 4, RFC 9110 section 9.2.2).
 */
const MCP_PRE_DELIVERY_ERROR_CODES: ReadonlySet<McpClientErrorCode> = new Set([
  "not_connected",
  "catalog_required",
  "catalog_stale",
  "unknown_tool",
  "write_tool",
  "invalid_arguments",
  "arguments_rejected",
  "insufficient_scope",
  "authorization_unavailable",
  "admission_full",
  "outside_scope",
]);

/** True for a code that proves the call was not delivered. */
export function isPreDeliveryErrorCode(code: McpClientErrorCode): boolean {
  return MCP_PRE_DELIVERY_ERROR_CODES.has(code);
}

/** Cap on error text persisted to an MCP row (connection `lastError`, ledger row). */
const MAX_MCP_ERROR_CHARS = 500;

/**
 * Error text with its cause chain. Node's `fetch` hides the real reason
 * (`ECONNREFUSED`, `EBLOCKEDHOST`) on `cause` behind "fetch failed".
 */
function causeChainText(err: unknown): string {
  const hosted = hostedEndpointErrorFrom(err);

  if (hosted) return hosted.message;

  return causeChain(err).map(toMessage).join(": ");
}

/**
 * Sanitize (ADR-0070), redact, and truncate MCP error text before storing it.
 * The SDK puts the whole remote response body in its error message.
 */
export function boundedMcpErrorText(err: unknown): string {
  return summarizeBody(sanitizeErrorMessage(causeChainText(err)), MAX_MCP_ERROR_CHARS);
}

/** The server demands sign-in: `UnauthorizedError`, or an `SdkHttpError` 401 from the version probe. */
export function isMcpAuthorizationChallenge(err: unknown): boolean {
  return causeChain(err).some(
    (link) =>
      UnauthorizedError.isInstance(link) || (link instanceof SdkHttpError && link.status === 401),
  );
}

/** Retry only socket and fetch failures, never a remote authorization or protocol answer. */
export function isMcpTransportFailure(err: unknown): boolean {
  if (isMcpAuthorizationChallenge(err) || hostedEndpointErrorFrom(err)) return false;

  return causeChain(err).some((link) => {
    if (link instanceof TypeError && link.message === "fetch failed") return true;

    if (!(link instanceof Error) || !("code" in link)) return false;

    return [
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "EAI_AGAIN",
      "UND_ERR_CONNECT_TIMEOUT",
    ].includes(String(link.code));
  });
}

/**
 * True when the endpoint caused the failure, false when Alfred did.
 * The `cause` test separates `fetch failed` from a plain `TypeError` bug.
 */
export function isMcpEndpointRefusal(err: unknown): boolean {
  return (
    hostedEndpointErrorFrom(err) !== null ||
    err instanceof McpClientError ||
    err instanceof McpApiKeyRejectedError ||
    SdkError.isInstance(err) ||
    (err instanceof TypeError && err.cause !== undefined)
  );
}

/** The endpoint refused the owner's API key. No consent screen can fix this, so the add fails. */
export class McpApiKeyRejectedError extends Error {
  constructor() {
    super("The MCP server rejected the supplied API key.");
    this.name = "McpApiKeyRejectedError";
  }
}

/** A deterministic client/broker rejection, safe for callers to branch on. */
export class McpClientError extends Error {
  readonly code: McpClientErrorCode;
  /** Set only when a response arrived (`invalid_output`), so the broker can store provenance. */
  readonly provenance?: McpResultProvenance;
  /**
   * Set only on `insufficient_scope`: the scopes that the server's challenge names. The repair
   * asks for them, not for a new sign-in (ADR-0138 amendment 2026-12-07, decision 1).
   */
  readonly requiredScopes?: readonly string[];

  constructor(
    code: McpClientErrorCode,
    message: string,
    options?: {
      provenance?: McpResultProvenance;
      cause?: unknown;
      requiredScopes?: readonly string[];
    },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "McpClientError";
    this.code = code;

    if (options?.provenance) this.provenance = options.provenance;

    if (options?.requiredScopes?.length) this.requiredScopes = [...options.requiredScopes];
  }
}

/**
 * The coded error for an HTTP 429 from the server, or `null` for any other failure. The status
 * says why the request failed. It does not say whether the tool had an effect.
 */
export function mcpRateLimitError(err: unknown): McpClientError | null {
  const limited = causeChain(err).some(
    (link) => link instanceof SdkHttpError && link.status === 429,
  );

  return limited
    ? new McpClientError("rate_limited", "The MCP server answered HTTP 429 (too many requests)", {
        cause: err,
      })
    : null;
}
