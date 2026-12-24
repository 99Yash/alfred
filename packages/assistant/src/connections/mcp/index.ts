/**
 * MCP connections: live client, protocol, session cache, authorization, and row access.
 * Not re-exported from `connections/index.ts`: importing it loads the client cache and
 * the vault (`check:architecture` enforces this). The ledger and approvals live in
 * `tool-runtime/mcp`; imports go only `tool-runtime -> connections`.
 * There is no `./connections/*` export, so this file and `./test-support` are the only doors.
 * Test-only names that grant authority go in `./test-support`.
 */

export {
  MCP_DEFAULT_REQUEST_TIMEOUT_MS,
  McpRawClient,
  type McpCallEnvelope,
  type McpPreparedToolCall,
} from "./client";

export type { ExternalToolRef } from "@alfred/contracts";

export {
  boundedMcpErrorText,
  isMcpAuthorizationChallenge,
  isMcpTransportFailure,
  isPreDeliveryErrorCode,
  McpClientError,
  mcpErrorCode,
  mcpConnectionRepair,
} from "./errors";

export { readMcpConnectionAlerts } from "./connection-alerts";

export {
  getMcpEndpointAuthorizer,
  withMcpEndpointAuthorization,
  type McpApiKeyCredentialReader,
  type McpAuthorizedEndpoint,
  type McpAuthorizedOAuth,
  type McpAuthorizedOAuthServer,
  type McpAuthorizedProtocol,
  type McpEndpointAuthorizer,
  type McpEndpointConnection,
  type McpEndpointNetworkPolicy,
} from "./endpoint-authorization";

export { persistApiKeyCredential, readApiKeyAuthForConnection } from "./api-key";

export {
  integrationOfMcpConnection,
  integrationOfMcpEndpoint,
  mcpScopeAdmits,
  mcpServerIdsAdmittedBy,
  type McpServerScope,
} from "./allowlist";

export {
  builtInBorrowsGoogleCredential,
  builtInEndpointHref,
  builtInProviderForEndpoint,
  builtInReadOnlyResourceTool,
  mcpServerSource,
  type BuiltInProvider,
} from "./built-ins";

export {
  BUILT_IN_EGRESS_READS,
  BUILT_IN_SECRET_READS,
  builtInOutputKind,
  builtInPinnable,
  builtInReadClass,
  builtInReadToolPinsOf,
  builtInToolPolicy,
  codeOwnsReadClass,
  type BuiltInToolPolicy,
  type BuiltInToolRef,
} from "./built-in-tool-policy";

export { readLiveGoogleWorkspaceCatalogs } from "./built-in-policy-drift";

export { syncGoogleWorkspaceConnections } from "./google-workspace";

export {
  GITHUB_MCP_CODE_CALLED_TOOLS,
  GITHUB_MCP_ENDPOINT_HREF,
  LINEAR_MCP_ENDPOINT_HREF,
  RAILWAY_MCP_CODE_CALLED_TOOLS,
  RAILWAY_MCP_ENDPOINT_HREF,
  RAILWAY_MCP_STORED_ISSUER,
} from "./constants";

export {
  mcpConnectionUsesOAuth,
  mcpConsentAsk,
  type McpConsentAsk,
  type McpConsentConnection,
} from "./consent";

// `projectCatalogRevision` stays private to publication.
export { canonicalArgsHash, descriptorHash } from "./hash";

export { catalogWords, connectionNameWords } from "./catalog-query";

export {
  inspectCurrentMcpToolLocal,
  inspectMcpToolLocal,
  searchMcpToolsLocal,
  toCurrentToolDiscoveryPage,
  type McpListToolsResult,
  type McpInspectToolResult,
  type McpRouteQuoter,
} from "./list-tools";

export { McpConnectionManager } from "./manager";

export { mcpReauthRepair } from "./repair";

export { parseMcpToolResult } from "./result";

export {
  mcpOAuthClientConfiguration,
  mcpOAuthProviderForConnection,
  McpOAuthAuthorizationRequiredError,
  needsMcpReauthorization,
  type McpBoundOAuthSession,
  type McpOAuthProviderForConnectionInput,
  type McpOAuthSessionFactory,
} from "./oauth";

export {
  ensureBuiltInConnection,
  listOwnedConnections,
  readOwnedConnection,
  updateConnection,
  updateConnectionUnlessDisconnected,
  type McpConnectionRemovalGate,
  type McpConnectionSummary,
} from "./persistence";

export { addUserMcpServer, isAddUserMcpServerRefusal } from "./provision";

export {
  adoptGithubAppGrant,
  detachGithubAppGrant,
  type GithubAppGrantOutcome,
  type GithubAppUserGrant,
} from "./github-app-grant";

export { getMcpConnectionManager } from "./runtime";

export { startMcpConnectionRecovery, stopMcpConnectionRecovery } from "./connection-recovery";

export { startMcpTraceSpan, type McpTraceContext } from "./trace";
