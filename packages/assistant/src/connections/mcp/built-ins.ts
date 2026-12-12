/**
 * Built-in MCP providers: endpoint, resource, and client policy pinned in code.
 * Browser-safe copy lives in `BUILT_IN_MCP_CATALOG`; this file holds what Alfred sends.
 * A static client's id and secret come from the boot env (`serverEnv()`), never from a row.
 * A rotated secret applies only after a restart.
 */

import {
  integrationDisplayName,
  sourceIdentitySchema,
  typedEntries,
  type BuiltInMCPProvider,
  type SourceIdentity,
} from "@alfred/contracts";
import type { McpServer } from "@alfred/db/schemas";
import { serverEnv } from "@alfred/env/server";

import { hostedEndpointKey } from "../hosted-endpoint";
import type { McpEndpointConnection } from "./endpoint-authorization";
import {
  CLICKUP_MCP_ENDPOINT_HREF,
  GITHUB_MCP_CODE_CALLED_TOOLS,
  GITHUB_MCP_ENDPOINT_HREF,
  GOOGLE_CALENDAR_MCP_ENDPOINT_HREF,
  GOOGLE_DOCS_MCP_ENDPOINT_HREF,
  GOOGLE_DRIVE_MCP_ENDPOINT_HREF,
  GOOGLE_GMAIL_MCP_ENDPOINT_HREF,
  GOOGLE_SHEETS_MCP_ENDPOINT_HREF,
  GOOGLE_SLIDES_MCP_ENDPOINT_HREF,
  GITHUB_MCP_ISSUER,
  LINEAR_MCP_ENDPOINT_HREF,
  LINEAR_MCP_READ_ENDPOINT_HREF,
  MCP_OAUTH_PENDING_IDENTITY,
  NOTION_MCP_ENDPOINT_HREF,
  POLYLANE_MCP_ENDPOINT_HREF,
  RAILWAY_MCP_CODE_CALLED_TOOLS,
  RAILWAY_MCP_ENDPOINT_HREF,
  SENTRY_MCP_ENDPOINT_HREF,
} from "./constants";

export type BuiltInOAuthConfig = {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
};

/**
 * How to get the OAuth client. `unavailable` is a refusal: never fall through to
 * dynamic registration, which the SDK does when it sees no client.
 * No arm names a missing client id or secret: the one pinned client is the GitHub App's,
 * and the boot parse requires both (`min(1)`). So a `static` client is always confidential.
 */
export type BuiltInClientResolution =
  | { readonly kind: "dynamic" }
  | { readonly kind: "static"; readonly client: BuiltInOAuthConfig }
  | { readonly kind: "unavailable"; readonly reason: "issuer_not_bound" }
  | {
      readonly kind: "unavailable";
      readonly reason: "authorization_server_requires_loopback";
      readonly provider: BuiltInProvider;
    };

/**
 * How a built-in connection gets its token.
 * - `oauth`: the connection holds its own grant from the MCP OAuth flow.
 * - `google_credential`: the connection holds no grant. Each request borrows the access token of
 *   the user's Google credential (ADR-0126). The Google connect flow owns consent and refresh.
 */
type BuiltInAuthKind = "oauth" | "google_credential";

/** One built-in. Every `URL` derives from `endpointHref`. */
type BuiltInDefinition = {
  readonly instanceKey: string;
  readonly auth: BuiltInAuthKind;
  readonly canonicalResource: string;
  readonly endpointHref: string;
  /**
   * A pre-registered client and its issuer. Absent means RFC 7591 dynamic registration.
   * GitHub needs it: no dynamic registration and no URL-based client ids. Its MCP uses the
   * GitHub App's client (ADR-0093 amendment 2026-11-12). The env keys are literals, not
   * `keyof ServerEnv`, which would let `"CLOUDFLARE_AI_GATEWAY_TOKEN"` go to a third party.
   */
  readonly staticClient?: {
    readonly issuer: string;
    readonly clientIdKey: "GITHUB_APP_CLIENT_ID";
    readonly clientSecretKey: "GITHUB_APP_CLIENT_SECRET";
  };
  /**
   * `"loopback-only"`: the server's dynamic registration accepts only
   * `http://localhost` callbacks and answers `400 invalid_redirect_uri` otherwise.
   * Judged per callback, so a local Alfred connects and a hosted one is refused up front.
   * No entry sets it today. Vercel did, and left the registry for its curated grant
   * (`docs/plans/archive/vercel-mcp-retirement.md`); the seam stays for the next such server.
   */
  readonly clientRegistrationRedirects?: "loopback-only" | undefined;
  /**
   * Baseline scopes for every authorize. Pinned because servers hide tools the
   * token lacks scope for, and the protocol never says so.
   * {@link mcpConsentAsk} adds the granted and demanded scopes only on a step-up.
   */
  readonly scopes: readonly string[];
  /**
   * The endpoint is a read-only resource (ADR-0094), so every tool must assert
   * `readOnlyHint` or `McpRawClient` refuses the refresh. A hint only ever narrows here.
   */
  readonly readOnlyCatalog: boolean;
  /**
   * A read-only resource beside a read-write endpoint (ADR-0130 decision 9). The connection holds
   * one grant and one catalog. Each tool that this endpoint lists takes its descriptor from it, and
   * a call to that tool goes to it, so the tool has structural read authority. If this catalog
   * breaks the ADR-0094 rule or fails to list, the client drops it for that refresh: the reads go
   * back to the main endpoint and its gates. Same origin as `endpointHref`: module load checks it.
   */
  readonly readEndpointHref?: string | undefined;
  /**
   * Negotiate the legacy `2025-11-25` era (ADR-0095). GitHub declares `x-mcp-header`,
   * which `assertSafeSchema` refuses; the legacy era makes it inert.
   * Stripping the keyword fails: GitHub enforces the header in the modern era.
   */
  readonly pinLegacyProtocol: boolean;
  /**
   * The tools that Alfred's own code calls by name, not the model. If admission leaves one out,
   * `McpRawClient` fails the whole catalog, so the row goes `failed` and the caller never gets
   * `unknown_tool` from a `ready` row. A tool that the server does not list is not checked.
   * The callers take their names from the same constant, so the two cannot drift.
   */
  readonly codeCalledTools?: readonly string[] | undefined;
  /** An `oauth` row starts with the pending identity. A `google_credential` row has no identity. */
  readonly initialState: {
    readonly authServerIdentity?: string;
    readonly status: "disconnected";
  };
};

/** A built-in row starts unauthorized. */
const BUILT_IN_INITIAL_STATE = {
  authServerIdentity: MCP_OAUTH_PENDING_IDENTITY,
  status: "disconnected",
} as const satisfies BuiltInDefinition["initialState"];

/**
 * A Google Workspace server (ADR-0126). It borrows the Google credential's token, so it has no
 * OAuth identity, no scope pin, and no client. The servers are read-write, so `mcp.call` keeps
 * its `high` floor. Code-owned policy entries lower the reads (`built-in-tool-policy.ts`).
 */
function googleWorkspaceServer(endpointHref: string): BuiltInDefinition {
  return {
    instanceKey: "default",
    auth: "google_credential",
    canonicalResource: endpointHref,
    endpointHref,
    scopes: [],
    readOnlyCatalog: false,
    pinLegacyProtocol: false,
    initialState: { status: "disconnected" },
  };
}

/** One entry per `BUILT_IN_MCP_CATALOG` provider; `satisfies` keeps the two in step. */
export const BUILT_IN_REGISTRY = {
  github: {
    instanceKey: "default",
    auth: "oauth",
    canonicalResource: GITHUB_MCP_ENDPOINT_HREF,
    endpointHref: GITHUB_MCP_ENDPOINT_HREF,
    // The GitHub App's client (ADR-0093 amendment 2026-11-12). The install callback gives
    // its user token to this connection (`adoptGithubAppGrant`), so one screen connects both.
    staticClient: {
      issuer: GITHUB_MCP_ISSUER,
      clientIdKey: "GITHUB_APP_CLIENT_ID",
      clientSecretKey: "GITHUB_APP_CLIENT_SECRET",
    },
    // Empty on purpose: an App user token has no scopes (`scope: ""`). The App's permissions and
    // its installed repos limit it. With such a token the endpoint lists all 28 tools (2026-11-12).
    // A non-empty pin would never be in the grant, and `mcpConsentAsk` would ask again each time.
    scopes: [],
    readOnlyCatalog: true,
    pinLegacyProtocol: true,
    // The merged-pull read (`verified-pull/github.ts`).
    codeCalledTools: GITHUB_MCP_CODE_CALLED_TOOLS,
    initialState: BUILT_IN_INITIAL_STATE,
  },
  linear: {
    instanceKey: "default",
    auth: "oauth",
    canonicalResource: LINEAR_MCP_ENDPOINT_HREF,
    endpointHref: LINEAR_MCP_ENDPOINT_HREF,
    // All declared scopes except `openid` and `email`. The grant opens the read endpoint too.
    scopes: ["read", "write"],
    readOnlyCatalog: false,
    readEndpointHref: LINEAR_MCP_READ_ENDPOINT_HREF,
    pinLegacyProtocol: false,
    initialState: BUILT_IN_INITIAL_STATE,
  },
  notion: {
    instanceKey: "default",
    auth: "oauth",
    canonicalResource: NOTION_MCP_ENDPOINT_HREF,
    endpointHref: NOTION_MCP_ENDPOINT_HREF,
    // Notion grants access by the pages the owner shares at consent, not by scope.
    scopes: ["default"],
    readOnlyCatalog: false,
    pinLegacyProtocol: false,
    initialState: BUILT_IN_INITIAL_STATE,
  },
  sentry: {
    instanceKey: "default",
    auth: "oauth",
    canonicalResource: SENTRY_MCP_ENDPOINT_HREF,
    endpointHref: SENTRY_MCP_ENDPOINT_HREF,
    // `org:read` alone hides the issue and event tools.
    scopes: ["org:read", "project:write", "team:write", "event:write"],
    readOnlyCatalog: false,
    pinLegacyProtocol: false,
    initialState: BUILT_IN_INITIAL_STATE,
  },
  polylane: {
    instanceKey: "default",
    auth: "oauth",
    canonicalResource: POLYLANE_MCP_ENDPOINT_HREF,
    endpointHref: POLYLANE_MCP_ENDPOINT_HREF,
    // Empty on purpose: neither metadata document declares `scopes_supported`.
    scopes: [],
    readOnlyCatalog: false,
    pinLegacyProtocol: false,
    initialState: BUILT_IN_INITIAL_STATE,
  },
  clickup: {
    instanceKey: "default",
    auth: "oauth",
    canonicalResource: CLICKUP_MCP_ENDPOINT_HREF,
    endpointHref: CLICKUP_MCP_ENDPOINT_HREF,
    // Both declared scopes. ADR-0088 keeps every call behind an approval.
    scopes: ["read", "write"],
    readOnlyCatalog: false,
    pinLegacyProtocol: false,
    initialState: BUILT_IN_INITIAL_STATE,
  },
  railway: {
    instanceKey: "default",
    auth: "oauth",
    canonicalResource: RAILWAY_MCP_ENDPOINT_HREF,
    endpointHref: RAILWAY_MCP_ENDPOINT_HREF,
    // Dynamic registration. The verified pull enforces `RAILWAY_MCP_STORED_ISSUER`.
    // `offline_access` gets the refresh token that keeps the connection `ready`.
    scopes: ["openid", "profile", "email", "offline_access", "workspace:member"],
    // The catalog has writes (`redeploy`), so it is not a read-only catalog.
    readOnlyCatalog: false,
    pinLegacyProtocol: false,
    // The verified pull's reads (`verified-pull/railway.ts`).
    codeCalledTools: RAILWAY_MCP_CODE_CALLED_TOOLS,
    initialState: BUILT_IN_INITIAL_STATE,
  },
  gmail: googleWorkspaceServer(GOOGLE_GMAIL_MCP_ENDPOINT_HREF),
  calendar: googleWorkspaceServer(GOOGLE_CALENDAR_MCP_ENDPOINT_HREF),
  drive: googleWorkspaceServer(GOOGLE_DRIVE_MCP_ENDPOINT_HREF),
  docs: googleWorkspaceServer(GOOGLE_DOCS_MCP_ENDPOINT_HREF),
  sheets: googleWorkspaceServer(GOOGLE_SHEETS_MCP_ENDPOINT_HREF),
  slides: googleWorkspaceServer(GOOGLE_SLIDES_MCP_ENDPOINT_HREF),
} as const satisfies Record<BuiltInMCPProvider, BuiltInDefinition>;

/** The built-ins that borrow the Google credential, in catalog order. */
export const GOOGLE_WORKSPACE_BUILT_INS: readonly BuiltInProvider[] = typedEntries(
  BUILT_IN_REGISTRY,
)
  .filter(([, entry]) => entry.auth === "google_credential")
  .map(([provider]) => provider);

/** The catalog owns the key space, not `keyof typeof BUILT_IN_REGISTRY`. */
export type BuiltInProvider = BuiltInMCPProvider;

/** The built-in that owns `endpoint`. A query or fragment never matches, so it cannot inherit the pinned client. */
function lookupBuiltIn(endpoint: URL): ResolvedDefinition | undefined {
  if (endpoint.search !== "" || endpoint.hash !== "") return undefined;

  return BY_ENDPOINT.get(hostedEndpointKey(endpoint));
}

/** Same, for a stored href. A corrupt href resolves to `undefined` instead of throwing. */
function lookupBuiltInHref(endpointUrl: string): ResolvedDefinition | undefined {
  try {
    return lookupBuiltIn(new URL(endpointUrl));
  } catch {
    return undefined;
  }
}

/** Pinned scopes for a built-in endpoint, empty for any other. */
export function builtInAuthorizationScopes(endpointUrl: string): readonly string[] {
  return lookupBuiltInHref(endpointUrl)?.scopes ?? [];
}

/**
 * Client config for a stored endpoint; all off for a user-added server.
 * Kept off the barrel. The risk gate uses {@link builtInReadOnlyResourceTool}.
 */
type BuiltInClientPolicy = Pick<
  BuiltInDefinition,
  "readOnlyCatalog" | "pinLegacyProtocol" | "codeCalledTools"
> & {
  readonly readEndpoint?: McpEndpointConnection;
};

export function builtInClientPolicy(endpointUrl: string): BuiltInClientPolicy {
  const definition = lookupBuiltInHref(endpointUrl);

  return {
    readOnlyCatalog: definition?.readOnlyCatalog ?? false,
    pinLegacyProtocol: definition?.pinLegacyProtocol ?? false,
    ...(definition?.codeCalledTools ? { codeCalledTools: definition.codeCalledTools } : {}),
    ...(definition?.readEndpoint ? { readEndpoint: definition.readEndpoint } : {}),
  };
}

/**
 * True when one tool of a stored revision reached Alfred from a built-in read-only resource
 * (ADR-0096). False when unsure, so the `high` floor holds. It is one when the
 * whole endpoint is one (GitHub), or the built-in has a read endpoint and the revision records
 * that the tool came from it (Linear, ADR-0130 decision 9). A user-added server is never one.
 */
export function builtInReadOnlyResourceTool(
  endpointUrl: string,
  servedByReadEndpoint: boolean,
): boolean {
  const definition = lookupBuiltInHref(endpointUrl);

  if (definition === undefined) return false;

  return (
    definition.readOnlyCatalog ||
    (servedByReadEndpoint && definition.readEndpointHref !== undefined)
  );
}

/**
 * True for a built-in whose reads come from a separate read endpoint, so the revision records the
 * route of each tool (Linear, ADR-0130 decision 9). False for a user-added server.
 */
export function builtInHasReadEndpoint(endpointUrl: string): boolean {
  return lookupBuiltInHref(endpointUrl)?.readEndpointHref !== undefined;
}

/** True for a built-in that borrows the Google credential's token (ADR-0126). */
export function builtInBorrowsGoogleCredential(endpointUrl: string): boolean {
  return lookupBuiltInHref(endpointUrl)?.auth === "google_credential";
}

/** The pinned endpoint of a built-in. Its host is a registry fact about the provider (ADR-0135 D3). */
export function builtInEndpointHref(provider: BuiltInProvider): string {
  return BUILT_IN_REGISTRY[provider].endpointHref;
}

/** The built-in provider for a stored endpoint. Derived, never stored (ADR-0093). */
export function builtInProviderForEndpoint(endpointUrl: string): BuiltInProvider | undefined {
  return lookupBuiltInHref(endpointUrl)?.provider;
}

/**
 * The source of an MCP server (ADR-0118 decision 2): a built-in resolves to its registry slug, and
 * a server that the user added is named by its id. `null` for an id that the parser refuses.
 */
export function mcpServerSource(
  server: Pick<McpServer, "id" | "endpointUrl">,
): SourceIdentity | null {
  const provider = builtInProviderForEndpoint(server.endpointUrl);

  const parsed = sourceIdentitySchema.safeParse(
    provider
      ? { kind: "integration", slug: provider }
      : { kind: "custom_mcp", serverId: server.id },
  );

  return parsed.success ? parsed.data : null;
}

type ResolvedDefinition = BuiltInDefinition & {
  readonly provider: BuiltInProvider;
  /** Origin of {@link BuiltInDefinition.staticClient}'s issuer, absent without one. */
  readonly issuerOrigin?: string;
  /** {@link BuiltInDefinition.readEndpointHref}, checked same-origin at module load. */
  readonly readEndpoint?: McpEndpointConnection;
};

/**
 * The read endpoint of a built-in. The read side sends this connection's token there, so a read
 * endpoint on another origin fails module load instead of leaking the token.
 */
function resolveReadEndpoint(
  provider: BuiltInProvider,
  definition: BuiltInDefinition,
): McpEndpointConnection | undefined {
  if (definition.readEndpointHref === undefined) return undefined;

  const endpointOrigin = new URL(definition.readEndpointHref).origin;

  if (endpointOrigin !== new URL(definition.endpointHref).origin) {
    throw new Error(
      `Built-in MCP '${provider}': the read endpoint ${definition.readEndpointHref} is not on the origin of ${definition.endpointHref}`,
    );
  }

  return { endpointUrl: definition.readEndpointHref, endpointOrigin };
}

const BY_ENDPOINT: ReadonlyMap<string, ResolvedDefinition> = new Map(
  typedEntries(BUILT_IN_REGISTRY).map(([provider, entry]): [string, ResolvedDefinition] => {
    // Widen so entries without `staticClient` still type the property.
    const definition: BuiltInDefinition = entry;
    const readEndpoint = resolveReadEndpoint(provider, definition);

    return [
      hostedEndpointKey(new URL(definition.endpointHref)),
      {
        ...definition,
        provider,
        ...(definition.staticClient
          ? { issuerOrigin: new URL(definition.staticClient.issuer).origin }
          : {}),
        ...(readEndpoint ? { readEndpoint } : {}),
      },
    ];
  }),
);

/** `redirectUrl` is required: the loopback refusal depends on it. */
export type BuiltInClientRequest = {
  readonly endpoint: URL;
  readonly redirectUrl: URL;
  readonly issuerHint?: string | undefined;
};

/**
 * How to get the OAuth client for `request.endpoint`. On `unavailable`, fail the authorize.
 * `issuerHint` from discovery must share the pinned issuer's origin.
 */
export function resolveBuiltInClient(request: BuiltInClientRequest): BuiltInClientResolution {
  const definition = lookupBuiltIn(request.endpoint);
  const staticClient = definition?.staticClient;
  const issuerHint = request.issuerHint;

  // Before the pin: no client works for a non-loopback callback on this server.
  if (
    definition?.clientRegistrationRedirects === "loopback-only" &&
    !isLoopbackCallback(request.redirectUrl)
  ) {
    return {
      kind: "unavailable",
      reason: "authorization_server_requires_loopback",
      provider: definition.provider,
    };
  }

  if (!staticClient) return { kind: "dynamic" };
  const issuer = issuerHint ? boundIssuer(definition, issuerHint) : staticClient.issuer;

  if (!issuer) return { kind: "unavailable", reason: "issuer_not_bound" };
  const env = serverEnv();

  return {
    kind: "static",
    client: {
      issuer,
      clientId: env[staticClient.clientIdKey],
      clientSecret: env[staticClient.clientSecretKey],
    },
  };
}

/** Owner-facing error for the integrations card. The loopback case must not suggest a setting. */
export function builtInClientUnavailableMessage(
  resolution: Extract<BuiltInClientResolution, { kind: "unavailable" }>,
): string {
  if (resolution.reason === "authorization_server_requires_loopback") {
    return (
      `${integrationDisplayName(resolution.provider)} only accepts OAuth clients that run on this ` +
      "computer, so it cannot be connected to Alfred's server."
    );
  }

  return "The authorization server does not match this server's pinned issuer.";
}

function boundIssuer(definition: ResolvedDefinition, issuerHint: string): string | undefined {
  let hint: URL;

  try {
    hint = new URL(issuerHint);
  } catch {
    return undefined;
  }

  return hint.origin === definition.issuerOrigin ? hint.href : undefined;
}

/**
 * `http:` on `localhost`, `127.0.0.0/8`, or `[::1]`, matched exactly.
 * Not `isBlockedHost`: that also covers private ranges these servers refuse.
 * `URL` already canonicalizes IPv4 forms. `https://localhost` and `localhost.` are refused on purpose.
 */
function isLoopbackCallback(url: URL): boolean {
  if (url.protocol !== "http:") return false;

  const host = url.hostname;

  return host === "localhost" || host === "[::1]" || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host);
}
