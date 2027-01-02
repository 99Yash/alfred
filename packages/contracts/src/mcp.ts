/**
 * Browser-safe MCP contracts: tool argument envelopes and the enums behind the MCP tables.
 * Anything that needs the MCP SDK or `node:crypto` stays in `@alfred/assistant`.
 */

import { z } from "zod";
import { enumGuard } from "./guards";
import {
  INTEGRATION_SLUGS,
  type CatalogSlug,
  type CredentialProvider,
  type IntegrationSlug,
} from "./integrations";
import { integrationRoutePrefix } from "./integrations/slugs";
import { LOOP_ENTITY_PROVIDERS } from "./loop-key";
import { OBJECT_STATE_CATEGORIES, isObjectVocabulary } from "./integration-objects";
import { typedKeys } from "./records";
import { TOOL_OUTPUT_KINDS, TOOL_RISK_TIERS } from "./tools";
import { TOOL_READ_CLASSES } from "./integrations/registry";
import { jsonObjectSchema, jsonValueSchema } from "./user-model";

// Durable connection status (`mcp_connections.status`).
export const mcpConnectionStatusValues = [
  "disconnected",
  "connecting",
  "ready",
  "stale",
  "auth_required",
  "failed",
] as const;

export type McpConnectionStatus = (typeof mcpConnectionStatusValues)[number];

export const mcpConnectionStatusSchema = z.enum(mcpConnectionStatusValues);

/** The longest MCP tool name that the client admits. A longer name refuses the whole catalog. */
export const MCP_TOOL_NAME_MAX_LENGTH = 128;

/**
 * The cap on a refusal reason. The longest reason is a compile refusal: about 60 characters of
 * client text, the tool name, and the compile error that `boundedMcpErrorText` cuts to about 520.
 */
export const MCP_REFUSED_TOOL_REASON_MAX_LENGTH = 1_000;

/**
 * One listed tool that catalog admission left out (`mcp_catalog_revisions.refused_tools`). Its
 * descriptor or schema broke a rule, so Alfred cannot call it; the other tools stay usable
 * (ADR-0095 amendment 2026-12-12). `reason` is client text that names the rule. It holds no server
 * text except the tool name and a bounded compile error.
 */
export const mcpRefusedToolSchema = z.object({
  name: z.string().min(1).max(MCP_TOOL_NAME_MAX_LENGTH),
  reason: z.string().min(1).max(MCP_REFUSED_TOOL_REASON_MAX_LENGTH),
});

export type McpRefusedTool = z.infer<typeof mcpRefusedToolSchema>;

/**
 * What repairs a broken MCP connection (ADR-0100 amendment 2026-12-12). `reconnect`: a new
 * sign-in or a reopen can fix it. `none_by_user`: a reconnect cannot, so no surface offers one.
 * Either the server's tool list breaks a rule in Alfred's client, and only a change to Alfred (or
 * to the server) repairs it, or the server is at its rate limit, and time repairs it.
 */
export const mcpConnectionRepairValues = ["reconnect", "none_by_user"] as const;

export type McpConnectionRepair = (typeof mcpConnectionRepairValues)[number];

/**
 * The repair route for one stored connection: OAuth goes to consent, any other connection
 * reconnects. The web tile, the delivery-alert banner, and the briefing block link here.
 */
export function mcpConnectionAuthorizePath(connectionId: string): string {
  return `/api/integrations/mcp/connections/${encodeURIComponent(connectionId)}/authorize`;
}

/** The connect route for a built-in. It creates the row if there is none, then goes to consent. */
export function mcpBuiltInConnectPath(provider: BuiltInMCPProvider): string {
  return `/api/integrations/mcp/built-ins/${provider}/connect`;
}

/**
 * The one connect door for a built-in. A built-in that its integration connects goes to that
 * integration's connect route (owner rule 2026-11-13: one GitHub control). Every MCP consent door
 * for such a row sends the browser there too.
 */
export function builtInMCPConnectPath(provider: BuiltInMCPProvider): string {
  const owner = BUILT_IN_MCP_CATALOG[provider].connectedBy;

  return owner === null
    ? mcpBuiltInConnectPath(provider)
    : `${integrationRoutePrefix(owner)}/connect`;
}

// Snapshot of the negotiated server identity, stored on `mcp_connections.server_identity`.
export const mcpServerIdentitySchema = z.object({
  protocolVersion: z.string(),
  serverName: z.string(),
  serverVersion: z.string(),
  hasTools: z.boolean(),
  toolsListChanged: z.boolean(),
});

export type McpServerIdentity = z.infer<typeof mcpServerIdentitySchema>;

// Reviewed per-tool effect and retry rules (`mcp_tool_policy`), separate from the risk tier:
// a low-risk write still gets ambiguous-write protection.
// Defaults: unknown is effectful, never retry.
export const mcpEffectClassValues = ["read", "write", "unknown"] as const;

export type McpEffectClass = (typeof mcpEffectClassValues)[number];

export const mcpEffectClassSchema = z.enum(mcpEffectClassValues);

export const mcpRetryContractValues = ["never", "same_key", "reconcile"] as const;

export type McpRetryContract = (typeof mcpRetryContractValues)[number];

export const mcpRetryContractSchema = z.enum(mcpRetryContractValues);

// Ledger axes on `mcp_invocation` (docs/research/mcp-ambiguous-write-outcomes.md):
// lifecycle is what Alfred did, outcome is what it can prove,
// disposition is what the broker may do next.
// `delivery_possible` is written before the call, so a crash still marks the write ambiguous.
export const mcpAttemptLifecycleValues = [
  "prepared",
  "delivery_possible",
  "response_received",
] as const;

export type McpAttemptLifecycle = (typeof mcpAttemptLifecycleValues)[number];

export const mcpAttemptLifecycleSchema = z.enum(mcpAttemptLifecycleValues);

export const mcpEffectOutcomeValues = ["succeeded", "rejected", "failed", "unknown"] as const;

export type McpEffectOutcome = (typeof mcpEffectOutcomeValues)[number];

export const mcpEffectOutcomeSchema = z.enum(mcpEffectOutcomeValues);

export const mcpRetryDispositionValues = ["safe", "blocked", "reconcile", "same_key_only"] as const;

export type McpRetryDisposition = (typeof mcpRetryDispositionValues)[number];

export const mcpRetryDispositionSchema = z.enum(mcpRetryDispositionValues);

// Recovery operations as the browser sees them. The raw staging input stays on the server.
export const mcpRecoveryDecisionSchema = z.enum(["confirmed_succeeded", "confirmed_not_applied"]);

export type McpRecoveryDecision = z.infer<typeof mcpRecoveryDecisionSchema>;

/** Body of the resolve route. */
export const mcpRecoveryDecisionBodySchema = z
  .object({ decision: mcpRecoveryDecisionSchema })
  .strict();

export type McpRecoveryDecisionBody = z.infer<typeof mcpRecoveryDecisionBodySchema>;

const mcpRecoveryOperationBaseSchema = z.object({
  invocationId: z.string(),
  connection: z.object({ id: z.string(), label: z.string() }).strict(),
  remoteName: z.string(),
  displayInput: jsonValueSchema.nullable(),
  lastError: z.string().nullable(),
  traceId: z.string().nullable(),
  stepId: z.string().nullable(),
  toolCallId: z.string().nullable(),
});

/**
 * Either an ambiguous call that may have been delivered, or a reserved successor that was not.
 * The successor's null outcome and timestamps prove a restart did not send or classify it.
 */
export const mcpRecoveryOperationSchema = z.union([
  mcpRecoveryOperationBaseSchema
    .extend({
      successorOf: z.string(),
      attemptLifecycle: z.literal("prepared"),
      effectOutcome: z.null(),
      retryDisposition: z.null(),
      deliveryPossibleAt: z.null(),
      responseReceivedAt: z.null(),
    })
    .strict(),
  mcpRecoveryOperationBaseSchema
    .extend({
      successorOf: z.string().nullable(),
      attemptLifecycle: z.enum(["delivery_possible", "response_received"]),
      effectOutcome: z.literal("unknown"),
      retryDisposition: z.literal("blocked"),
      deliveryPossibleAt: z.coerce.date(),
      responseReceivedAt: z.coerce.date().nullable(),
    })
    .strict(),
]);

export type McpRecoveryOperation = z.infer<typeof mcpRecoveryOperationSchema>;

export const MCP_RECOVERY_PAGE_SIZE = 20;

export const mcpRecoveryCursorSchema = z.string().min(1);

export const mcpRecoveryOperationsPageQuerySchema = z
  .object({ cursor: mcpRecoveryCursorSchema.optional() })
  .strict();

export type McpRecoveryOperationsPageQuery = z.infer<typeof mcpRecoveryOperationsPageQuerySchema>;

export const mcpRecoveryOperationsPageInputSchema = mcpRecoveryOperationsPageQuerySchema
  .extend({ userId: z.string().min(1) })
  .strict();

export type McpRecoveryOperationsPageInput = z.infer<typeof mcpRecoveryOperationsPageInputSchema>;

/**
 * One page of the recovery list. The read never repairs a row.
 * `awaitingRepair` counts calls that finished but have no broker settlement yet;
 * they join `operations` after the broker repairs them.
 */
export const mcpRecoveryOperationsPageSchema = z
  .object({
    operations: z.array(mcpRecoveryOperationSchema).max(MCP_RECOVERY_PAGE_SIZE),
    nextCursor: z.string().min(1).nullable(),
    awaitingRepair: z.number().int().nonnegative(),
  })
  .strict();

export type McpRecoveryOperationsPage = z.infer<typeof mcpRecoveryOperationsPageSchema>;

export const mcpRecoveryMutationStatusSchema = z.enum([
  "resolved",
  "completed",
  "tool_error",
  "ambiguous",
  "blocked",
]);

export const mcpRecoveryMutationResultSchema = z
  .object({
    status: mcpRecoveryMutationStatusSchema,
    invocationId: z.string(),
    successorInvocationId: z.string().nullable(),
  })
  .strict();

export type McpRecoveryMutationResult = z.infer<typeof mcpRecoveryMutationResultSchema>;

// Add a server by URL. The label defaults to the endpoint host.
export const MCP_ADD_SERVER_MAX_URL_LENGTH = 2_048;

export const MCP_ADD_SERVER_MAX_LABEL_LENGTH = 100;

// Owner-supplied API key, placed in one header or one query parameter.
// The store seals the value after the route parses it.
export const MCP_API_KEY_MAX_LENGTH = 4_096;

export const MCP_API_KEY_MAX_PLACEMENT_NAME_LENGTH = 128;

/**
 * Headers a stored key may not use, because `fetch` or the MCP transport sets them.
 * `authorization` is allowed: a bearer key there is the usual case. Compare lowercase.
 */
export const MCP_API_KEY_REFUSED_HEADERS = [
  "host",
  "content-type",
  "accept",
  "content-length",
  "connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "mcp-session-id",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
  "last-event-id",
] as const;

const MCP_API_KEY_REFUSED_HEADER_SET: ReadonlySet<string> = new Set(MCP_API_KEY_REFUSED_HEADERS);

/**
 * RFC 9110 `token` characters. Other header names make `Headers.set` throw at request time.
 * Query names use the same rule.
 */
const MCP_API_KEY_PLACEMENT_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function isPlacementNameToken(name: string): boolean {
  return MCP_API_KEY_PLACEMENT_NAME_TOKEN.test(name);
}

const mcpApiKeyPlacementNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MCP_API_KEY_MAX_PLACEMENT_NAME_LENGTH);

export const mcpApiKeyPlacementSchema = z.discriminatedUnion("in", [
  z
    .object({ in: z.literal("header"), name: mcpApiKeyPlacementNameSchema })
    .strict()
    .refine((placement) => !MCP_API_KEY_REFUSED_HEADER_SET.has(placement.name.toLowerCase()), {
      path: ["name"],
      message: "This header is owned by the MCP transport or the HTTP stack",
    })
    .refine((placement) => isPlacementNameToken(placement.name), {
      path: ["name"],
      message: "A placement name must be an RFC 9110 token",
    }),
  z
    .object({ in: z.literal("query"), name: mcpApiKeyPlacementNameSchema })
    .strict()
    .refine((placement) => isPlacementNameToken(placement.name), {
      path: ["name"],
      message: "A placement name must be an RFC 9110 token",
    }),
]);

export type McpApiKeyPlacement = z.infer<typeof mcpApiKeyPlacementSchema>;

export const mcpApiKeyAuthSchema = z
  .object({
    kind: z.literal("api_key"),
    placement: mcpApiKeyPlacementSchema,
    value: z.string().min(1).max(MCP_API_KEY_MAX_LENGTH),
  })
  .strict();

/** The plaintext key, sent once to the create route. */
export type McpApiKeyAuth = z.infer<typeof mcpApiKeyAuthSchema>;

/** No `auth` means no-auth. OAuth is discovered from the endpoint, not sent here. */
export const mcpAddServerAuthSchema = z.discriminatedUnion("kind", [mcpApiKeyAuthSchema]);

export type McpAddServerAuth = z.infer<typeof mcpAddServerAuthSchema>;

export const mcpAddServerBodySchema = z
  .object({
    endpointUrl: z.url().max(MCP_ADD_SERVER_MAX_URL_LENGTH),
    label: z.string().trim().min(1).max(MCP_ADD_SERVER_MAX_LABEL_LENGTH).optional(),
    auth: mcpAddServerAuthSchema.optional(),
  })
  .strict();

export type McpAddServerBody = z.infer<typeof mcpAddServerBodySchema>;

/** Rename changes only the label. It shares the create length limit. */
export const mcpRenameConnectionBodySchema = z
  .object({ label: z.string().trim().min(1).max(MCP_ADD_SERVER_MAX_LABEL_LENGTH) })
  .strict();

export type McpRenameConnectionBody = z.infer<typeof mcpRenameConnectionBodySchema>;

// Built-in MCP servers. The keys are the provider names (ADR-0093).
// This is the display half; `BUILT_IN_REGISTRY` in `@alfred/assistant` is the server half,
// and each must cover the other's keys or the build fails.
export interface McpBuiltInEntry {
  /** The slug whose logo the tile uses. Only `CatalogSlug` entries have a logo. */
  readonly slug: CatalogSlug;
  /**
   * The product name, with no "MCP" in it (owner rule, 2026-11-12). The owner sees one
   * integration, not a protocol. A second server for one product adds a qualifier, not "MCP".
   */
  readonly label: string;
  readonly blurb: string;
  /**
   * The integration whose connect and disconnect also open and end this server, or `null`. Such a
   * server has no lifecycle control of its own (owner rule 2026-11-13: one GitHub control).
   */
  readonly connectedBy: CredentialProvider | null;
}

export const BUILT_IN_MCP_CATALOG = {
  github: {
    slug: "github",
    label: "GitHub",
    blurb: "Read pull requests, issues, and code.",
    connectedBy: "github",
  },
  linear: {
    slug: "linear",
    label: "Linear",
    blurb: "Work with Linear issues, projects, and cycles.",
    connectedBy: null,
  },
  notion: {
    slug: "notion",
    label: "Notion",
    blurb: "Work with Notion pages and databases.",
    connectedBy: null,
  },
  sentry: {
    slug: "sentry",
    label: "Sentry",
    blurb: "Investigate Sentry issues and error events.",
    connectedBy: null,
  },
  railway: {
    slug: "railway",
    label: "Railway",
    blurb: "Read Railway deployment status.",
    connectedBy: null,
  },
  polylane: {
    slug: "polylane",
    label: "Polylane",
    blurb: "Read production logs, metrics, traces, and tracked issues.",
    connectedBy: null,
  },
  clickup: {
    slug: "clickup",
    label: "ClickUp",
    blurb: "Work with ClickUp tasks, docs, and chat.",
    connectedBy: null,
  },
  // The Google Workspace MCP servers (ADR-0126). They use the Google credential, so the Google
  // connect opens them all and the Google disconnect ends them. One server for each product.
  gmail: {
    slug: "gmail",
    label: "Gmail",
    blurb: "Search, read, label, and draft mail.",
    connectedBy: "google",
  },
  calendar: {
    slug: "calendar",
    label: "Google Calendar",
    blurb: "Read and change calendar events.",
    connectedBy: "google",
  },
  drive: {
    slug: "drive",
    label: "Google Drive",
    blurb: "Find, read, and create Drive files.",
    connectedBy: "google",
  },
  docs: {
    slug: "docs",
    label: "Google Docs",
    blurb: "Read and edit documents.",
    connectedBy: "google",
  },
  sheets: {
    slug: "sheets",
    label: "Google Sheets",
    blurb: "Read and edit spreadsheets.",
    connectedBy: "google",
  },
  slides: {
    slug: "slides",
    label: "Google Slides",
    blurb: "Read and edit presentations.",
    connectedBy: "google",
  },
} as const satisfies Record<string, McpBuiltInEntry>;

export type BuiltInMCPProvider = keyof typeof BUILT_IN_MCP_CATALOG;

/** In catalog order, which is also the page order. */
export const BUILT_IN_MCP_PROVIDERS: readonly BuiltInMCPProvider[] =
  typedKeys(BUILT_IN_MCP_CATALOG);

export const isBuiltInMCPProvider = enumGuard(BUILT_IN_MCP_PROVIDERS);

/**
 * The built-ins of one integration, in catalog order. The two key spaces stay separate
 * (ADR-0093): a built-in key names a server, and its `slug` names the integration. Today
 * each key equals its slug by chance, so never test an integration slug as a built-in key.
 */
export function builtInMCPProvidersOf(slug: CatalogSlug): readonly BuiltInMCPProvider[] {
  return BUILT_IN_MCP_PROVIDERS.filter((provider) => BUILT_IN_MCP_CATALOG[provider].slug === slug);
}

/**
 * The built-ins that a run's integration allowlist admits: those whose integration is on it.
 * A user-added server has no integration, so a non-empty allowlist never admits one. An empty
 * allowlist sets no limit; the caller checks for it first.
 */
export function builtInMCPProvidersAdmittedBy(
  allowedIntegrations: readonly IntegrationSlug[],
): readonly BuiltInMCPProvider[] {
  return BUILT_IN_MCP_PROVIDERS.filter((provider) =>
    allowedIntegrations.includes(BUILT_IN_MCP_CATALOG[provider].slug),
  );
}

// MCP `ContentBlock` types, plus `unknown` for any future shape.
export const mcpContentKindValues = [
  "text",
  "image",
  "audio",
  "resource_link",
  "resource",
  "unknown",
] as const;

export type McpContentKind = (typeof mcpContentKindValues)[number];

export const mcpContentKindSchema = z.enum(mcpContentKindValues);

// What the server returned, without the payload (`mcp_invocation.result_provenance`).
// Counts and flags only; resource links are counted, never fetched.
export const mcpResultProvenanceSchema = z.object({
  /** The server reported a tool problem after execution; this does not prove no effect. */
  isError: z.boolean(),
  hasStructuredContent: z.boolean(),
  /**
   * True only when an output schema exists and the content passed it.
   * False also means no schema, or a tool error.
   * An `invalid_output` error still carries this envelope.
   */
  outputSchemaValidated: z.boolean(),
  contentBlockCount: z.number().int().nonnegative(),
  /** Block count per kind. Only kinds that occur appear. */
  contentKinds: z.partialRecord(mcpContentKindSchema, z.number().int().nonnegative()),
  // No `truncated` flag: the client no longer bounds the response, the recipient does (ADR-0124
  // amendment 2026-11-18 (b)). A row from before that change still holds the old key.
});

export type McpResultProvenance = z.infer<typeof mcpResultProvenanceSchema>;

/**
 * The remote tool that the model or a program selects (ADR-0088 amendment 2026-11-18). It has no
 * catalog revision: the server binds the revision when the call is proposed, so the model never
 * copies a hash. `kind` marks a connected hit in a search result.
 */
export const mcpToolRefSchema = z
  .object({
    kind: z.literal("mcp"),
    connectionId: z.string().min(1),
    remoteName: z.string().min(1),
  })
  .strict();

export type McpToolRef = z.infer<typeof mcpToolRefSchema>;

/**
 * A remote tool at one catalog revision. The server and the owner's settings page use it; the
 * model never sees it. On `mcp.call` the revision is the one that the server bound to the
 * proposal, so it is part of the staging input hash. A mismatch throws `catalog_stale`.
 * `McpRawClient.callTool` validates `arguments`; this file does not.
 */
export const mcpExternalToolRefSchema = z
  .object({
    ...mcpToolRefSchema.shape,
    catalogRevision: z.string().min(1),
  })
  .strict();

export type ExternalToolRef = z.infer<typeof mcpExternalToolRefSchema>;

/** The model-facing form of a ref: the revision stays on the server. */
export function toMcpToolRef(ref: McpToolRef): McpToolRef {
  return { kind: "mcp", connectionId: ref.connectionId, remoteName: ref.remoteName };
}

/** The tool a `/connections/:id/tools/*` route names. The path owns the connection. */
export const mcpConnectionToolTargetSchema = mcpExternalToolRefSchema.pick({
  remoteName: true,
  catalogRevision: true,
});

export type McpConnectionToolTarget = z.infer<typeof mcpConnectionToolTargetSchema>;

const mcpCallFields = {
  connectionId: mcpToolRefSchema.shape.connectionId,
  remoteName: mcpToolRefSchema.shape.remoteName,
  /** Passed through unchanged. A record schema keeps every key on re-parse. */
  arguments: jsonObjectSchema,
};

/** What the model sends to `mcp.call`: the tool by connection and name, and its arguments. */
export const mcpCallModelInput = z.object(mcpCallFields).strict();

export type McpCallModelInput = z.infer<typeof mcpCallModelInput>;

/**
 * The runtime input of `mcp.call`. Only the server writes `catalogRevision`: dispatch binds it
 * before the approval decision (ADR-0088 amendment 2026-11-18), and the staging row saves it.
 * It is absent only on a call that the server did not bind yet.
 */
export const mcpCallInput = z
  .object({ ...mcpCallFields, catalogRevision: z.string().min(1).optional() })
  .strict();

export type McpCallInput = z.infer<typeof mcpCallInput>;

/**
 * A saved `mcp.call` input with its bound revision. The broker and recovery parse a staging row
 * with it, so a row with no revision never runs. A row from before the amendment has one too.
 */
export const mcpBoundCallInput = z
  .object({ ...mcpCallFields, catalogRevision: z.string().min(1) })
  .strict();

export type McpBoundCallInput = z.infer<typeof mcpBoundCallInput>;

/**
 * A remote tool name as words a person reads: `list_deployments`, `list-deployments`, and
 * `listDeployments` all give `"list deployments"`. The name is the server's own, an open string,
 * so `humanizeSlug` does not apply.
 */
export function mcpRemoteToolPhrase(remoteName: string): string {
  return remoteName
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-\s]+/g, " ")
    .trim()
    .toLowerCase();
}

/** Page cap, so one result never dumps the whole catalog (up to 1,000 tools). */
export const MCP_LIST_TOOLS_MAX_LIMIT = 50;

export const MCP_LIST_TOOLS_DEFAULT_LIMIT = 25;

/**
 * Page detail: `summary` (default) is name, title, and short description; `names` is name only.
 * No `full` tier: a descriptor can be 128 KB, so full descriptors come one at a time via `ref`.
 */
export const mcpListToolsDetailValues = ["names", "summary"] as const;

export type McpListToolsDetail = (typeof mcpListToolsDetailValues)[number];

export const mcpListToolsDetailSchema = z.enum(mcpListToolsDetailValues);

export const mcpToolSearchInputSchema = z
  .object({
    /** Matches name, title, and description, not the connection label. */
    query: z.string().max(200).optional(),
    namespace: z.string().min(1).optional(),
    connectionId: z.string().min(1).optional(),
    detail: mcpListToolsDetailSchema.optional(),
    cursor: z.string().max(512).optional(),
    limit: z.coerce.number().int().positive().max(MCP_LIST_TOOLS_MAX_LIMIT).optional(),
  })
  .strict();

export type McpToolSearchInput = z.infer<typeof mcpToolSearchInputSchema>;

export const mcpToolInspectInputSchema = z
  .object({
    ref: mcpToolRefSchema,
  })
  .strict();

export type McpToolInspectInput = z.infer<typeof mcpToolInspectInputSchema>;

export const mcpDiscoveryConnectionSchema = z
  .object({
    id: z.string().min(1),
    instanceKey: z.string().min(1),
    label: z.string().min(1),
  })
  .strict();

export type McpDiscoveryConnection = z.infer<typeof mcpDiscoveryConnectionSchema>;

function enforceConnectionRefIdentity(
  input: { ref: ExternalToolRef; connection: McpDiscoveryConnection },
  ctx: z.RefinementCtx,
): void {
  if (input.connection.id !== input.ref.connectionId) {
    ctx.addIssue({
      code: "custom",
      path: ["connection", "id"],
      message: "MCP discovery connection id must match the tool reference",
    });
  }
}

function enforceInspectionIdentity(
  input: {
    ref: ExternalToolRef;
    connection: McpDiscoveryConnection;
    tool: z.infer<typeof jsonObjectSchema>;
  },
  ctx: z.RefinementCtx,
): void {
  enforceConnectionRefIdentity(input, ctx);

  if (input.tool.name !== input.ref.remoteName) {
    ctx.addIssue({
      code: "custom",
      path: ["tool", "name"],
      message: "MCP inspected tool name must match the tool reference",
    });
  }
}

export const mcpToolDiscoveryHitSchema = z
  .object({
    ref: mcpExternalToolRefSchema,
    namespace: z.string().min(1),
    connection: mcpDiscoveryConnectionSchema,
    title: z.string().optional(),
    description: z.string().optional(),
  })
  .strict()
  .superRefine(enforceConnectionRefIdentity);

export type McpToolDiscoveryHit = z.infer<typeof mcpToolDiscoveryHitSchema>;

export const mcpToolDiscoveryPageSchema = z
  .object({
    status: z.literal("tools"),
    tools: z.array(mcpToolDiscoveryHitSchema).max(MCP_LIST_TOOLS_MAX_LIMIT),
    nextCursor: z.string().min(1).nullable(),
  })
  .strict();

export type McpToolDiscoveryPage = z.infer<typeof mcpToolDiscoveryPageSchema>;

export const mcpToolInspectionSuccessSchema = z
  .object({
    status: z.literal("tool"),
    ref: mcpExternalToolRefSchema,
    connection: mcpDiscoveryConnectionSchema,
    tool: jsonObjectSchema,
  })
  .strict()
  .superRefine(enforceInspectionIdentity);

export type McpToolInspectionSuccess = z.infer<typeof mcpToolInspectionSuccessSchema>;

export const mcpToolInspectionNotFoundSchema = z
  .object({
    status: z.literal("not_found"),
    ref: mcpExternalToolRefSchema,
    message: z.string(),
  })
  .strict();

export type McpToolInspectionNotFound = z.infer<typeof mcpToolInspectionNotFoundSchema>;

export const mcpToolInspectionCatalogStaleSchema = z
  .object({
    status: z.literal("catalog_stale"),
    ref: mcpExternalToolRefSchema,
    message: z.string(),
  })
  .strict();

export type McpToolInspectionCatalogStale = z.infer<typeof mcpToolInspectionCatalogStaleSchema>;

export const mcpToolInspectionResultSchema = z.union([
  mcpToolInspectionSuccessSchema,
  mcpToolInspectionNotFoundSchema,
  mcpToolInspectionCatalogStaleSchema,
]);

export type McpToolInspectionResult = z.infer<typeof mcpToolInspectionResultSchema>;

// Policy review of one exact descriptor (ADR-0088, ADR-0096).
// The server derives `descriptorHash` and `policyRevision`, so the client cannot send them.
export const MCP_TOOL_POLICY_NOTE_MAX = 500;

/**
 * The owner's read class and output kind of a reviewed read (ADR-0130 amendment (a)). They apply
 * only when code does not own the read. `null`: no class, so the read asks under `gated`, and no
 * output, so it stays direct. Only a `read` review can set them.
 */
const mcpToolPolicyReadFields = {
  readClass: z.enum(TOOL_READ_CLASSES).nullable(),
  outputKind: z.enum(TOOL_OUTPUT_KINDS).nullable(),
};

/** `catalogRevision` is the revision the owner saw. The server refuses a stale one. */
export const mcpToolPolicyReviewInputSchema = z
  .object({
    ...mcpConnectionToolTargetSchema.shape,
    riskTier: z.enum(TOOL_RISK_TIERS),
    effectClass: mcpEffectClassSchema,
    retryContract: mcpRetryContractSchema,
    ...mcpToolPolicyReadFields,
    note: z.string().trim().max(MCP_TOOL_POLICY_NOTE_MAX).nullable(),
  })
  .strict()
  .refine(
    (review) =>
      review.effectClass === "read" || (review.readClass === null && review.outputKind === null),
    { message: "Only a read review sets the read class and the output kind" },
  );

export type McpToolPolicyReviewInput = z.infer<typeof mcpToolPolicyReviewInputSchema>;

/** `policyRevision` only goes up. */
export const mcpToolPolicySchema = z
  .object({
    riskTier: z.enum(TOOL_RISK_TIERS),
    effectClass: mcpEffectClassSchema,
    retryContract: mcpRetryContractSchema,
    ...mcpToolPolicyReadFields,
    note: z.string().nullable(),
    policyRevision: z.number().int().positive(),
    reviewedAt: z.string().nullable(),
  })
  .strict();

export type McpToolPolicy = z.infer<typeof mcpToolPolicySchema>;

/**
 * What the rule on one server tool binds to (ADR-0130 amendment (c)): the integration whose rule
 * governs the server (its provider, else `mcp`), and the tool's descriptor at the named revision.
 */
export const mcpServerToolRuleTargetSchema = z
  .object({
    integration: z.enum(INTEGRATION_SLUGS),
    descriptorHash: z.string().min(1),
  })
  .strict();

export type McpServerToolRuleTarget = z.infer<typeof mcpServerToolRuleTargetSchema>;

/**
 * `drifted`: reviewed under an older descriptor, so the default floor applies again.
 * A missing connection is a 404, not a state. A state with a resolved descriptor carries its
 * `ruleTarget`.
 */
export const mcpToolPolicyStateSchema = z.union([
  z
    .object({
      status: z.literal("reviewed"),
      ref: mcpExternalToolRefSchema,
      policy: mcpToolPolicySchema,
      ruleTarget: mcpServerToolRuleTargetSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("unreviewed"),
      ref: mcpExternalToolRefSchema,
      ruleTarget: mcpServerToolRuleTargetSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("drifted"),
      ref: mcpExternalToolRefSchema,
      previous: mcpToolPolicySchema,
      ruleTarget: mcpServerToolRuleTargetSchema,
    })
    .strict(),
  z.object({ status: z.literal("catalog_stale"), ref: mcpExternalToolRefSchema }).strict(),
  z.object({ status: z.literal("not_found"), ref: mcpExternalToolRefSchema }).strict(),
]);

export type McpToolPolicyState = z.infer<typeof mcpToolPolicyStateSchema>;

// Health mapping: how one read-only MCP result becomes object-state rows.
// It binds to the same descriptor as the policy review but is a separate record.

export const MCP_HEALTH_MAPPING_NOTE_MAX = 500;

export const MCP_HEALTH_MAPPING_PATH_MAX = 200;

export const MCP_HEALTH_MAPPING_TOKEN_MAX = 80;

export const MCP_HEALTH_MAPPING_STATE_TOKEN_MAX = 32;

export const MCP_HEALTH_MAPPING_ARGUMENT_MAX_BYTES = 16_384;

export const MCP_HEALTH_MAPPING_RESULT_ITEM_MAX = 50;

export const MCP_HEALTH_MAPPING_OBJECT_TITLE_MAX = 300;

export const MCP_HEALTH_MAPPING_OBJECT_URL_MAX = 2_048;

/** Branded, so a raw string does not compile in the title slot of the MCP health fold input. The bound counts UTF-16 code units. */
export const mcpHealthObjectTitleSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => value.length <= MCP_HEALTH_MAPPING_OBJECT_TITLE_MAX, {
    message: `Object title must be at most ${MCP_HEALTH_MAPPING_OBJECT_TITLE_MAX} UTF-16 code units`,
  })
  .brand<"McpHealthObjectTitle">();

export type McpHealthObjectTitle = z.output<typeof mcpHealthObjectTitleSchema>;

/**
 * HTTPS only. The bound counts UTF-16 code units of the trimmed value. Branded, so a raw string
 * does not compile in the url slot of the MCP health fold input.
 */
export const mcpHealthObjectUrlSchema = z
  .string()
  .trim()
  .refine((value) => value.length <= MCP_HEALTH_MAPPING_OBJECT_URL_MAX, {
    message: `Object URL must be at most ${MCP_HEALTH_MAPPING_OBJECT_URL_MAX} UTF-16 code units`,
  })
  .pipe(z.url().refine((value) => value.startsWith("https://"), "Object URL must use HTTPS"))
  .brand<"McpHealthObjectUrl">();

export type McpHealthObjectUrl = z.output<typeof mcpHealthObjectUrlSchema>;

/**
 * Dot-separated keys, not JSONPath, so there is no expression language to inject.
 * `""` is the response root and only makes sense for `itemsPath`.
 */
const mcpHealthMappingPathSchema = z
  .string()
  .trim()
  .max(MCP_HEALTH_MAPPING_PATH_MAX)
  .refine(
    (value) =>
      value === "" ||
      value
        .split(".")
        .every(
          (segment) =>
            /^[A-Za-z0-9_-]{1,64}$/.test(segment) &&
            !["__proto__", "prototype", "constructor"].includes(segment),
        ),
    "Use dot-separated object keys, for example data.items",
  );

const mcpHealthMappingFieldPathSchema = mcpHealthMappingPathSchema.refine(
  (value) => value.length > 0,
  "A field path must name at least one object key",
);

const mcpHealthStateMappingSchema = z
  .object({
    token: z.string().trim().min(1).max(MCP_HEALTH_MAPPING_TOKEN_MAX),
    state: z.enum(OBJECT_STATE_CATEGORIES),
  })
  .strict();

/**
 * Loop providers an MCP health mapping may name. Not `issue`: that is the fallback for any sender,
 * so a human email could trigger the fold. Not a slug with its own object vocabulary: its own
 * reader stays authoritative (ADR-0062).
 */
const MCP_HEALTH_IDENTITY_PROVIDERS = LOOP_ENTITY_PROVIDERS.filter(
  (provider) => provider !== "issue" && !isObjectVocabulary(provider),
);

/**
 * `itemsPath` finds an array; field paths read from each item.
 * `stateMappings` match tokens exactly and case-sensitively. An unmapped token changes nothing.
 */
export const mcpHealthMappingDefinitionSchema = z
  .object({
    itemsPath: mcpHealthMappingPathSchema,
    /** The loop-key provider this mapping answers for. */
    identityProvider: z.enum(MCP_HEALTH_IDENTITY_PROVIDERS),
    fields: z
      .object({
        identity: mcpHealthMappingFieldPathSchema,
        state: mcpHealthMappingFieldPathSchema,
        title: mcpHealthMappingPathSchema,
        url: mcpHealthMappingPathSchema,
      })
      .strict(),
    stateMappings: z
      .array(mcpHealthStateMappingSchema)
      .min(1)
      .max(MCP_HEALTH_MAPPING_STATE_TOKEN_MAX)
      .superRefine((mappings, ctx) => {
        const seen = new Set<string>();

        mappings.forEach((mapping, index) => {
          if (seen.has(mapping.token)) {
            ctx.addIssue({
              code: "custom",
              message: `State token '${mapping.token}' is mapped more than once`,
              path: [index, "token"],
            });
          }

          seen.add(mapping.token);
        });
      }),
    /** The MCP client validates these again at call time. */
    arguments: jsonObjectSchema.refine(
      (value) =>
        new TextEncoder().encode(JSON.stringify(value)).length <=
        MCP_HEALTH_MAPPING_ARGUMENT_MAX_BYTES,
      `Health mapping arguments must be at most ${MCP_HEALTH_MAPPING_ARGUMENT_MAX_BYTES} bytes`,
    ),
  })
  .strict();

export type McpHealthMappingDefinition = z.infer<typeof mcpHealthMappingDefinitionSchema>;

/** `readOnly: true` is the owner's own statement that the tool only reads. */
export const mcpHealthMappingReviewInputSchema = z
  .object({
    ...mcpConnectionToolTargetSchema.shape,
    readOnly: z.literal(true),
    definition: mcpHealthMappingDefinitionSchema,
    note: z.string().trim().max(MCP_HEALTH_MAPPING_NOTE_MAX).nullable(),
  })
  .strict();

export type McpHealthMappingReviewInput = z.infer<typeof mcpHealthMappingReviewInputSchema>;

export const mcpHealthMappingSchema = z
  .object({
    definition: mcpHealthMappingDefinitionSchema,
    note: z.string().nullable(),
    mappingRevision: z.number().int().positive(),
    reviewedAt: z.string().nullable(),
  })
  .strict();

export type McpHealthMapping = z.infer<typeof mcpHealthMappingSchema>;

/** Only `reviewed` lets the mapping run. */
export const mcpHealthMappingStateSchema = z.union([
  z
    .object({
      status: z.literal("reviewed"),
      ref: mcpExternalToolRefSchema,
      mapping: mcpHealthMappingSchema,
    })
    .strict(),
  z.object({ status: z.literal("unreviewed"), ref: mcpExternalToolRefSchema }).strict(),
  z
    .object({
      status: z.literal("drifted"),
      ref: mcpExternalToolRefSchema,
      previous: mcpHealthMappingSchema,
    })
    .strict(),
  z.object({ status: z.literal("invalid"), ref: mcpExternalToolRefSchema }).strict(),
  z.object({ status: z.literal("catalog_stale"), ref: mcpExternalToolRefSchema }).strict(),
  z.object({ status: z.literal("not_found"), ref: mcpExternalToolRefSchema }).strict(),
  z.object({ status: z.literal("not_read_only"), ref: mcpExternalToolRefSchema }).strict(),
]);

export type McpHealthMappingState = z.infer<typeof mcpHealthMappingStateSchema>;
