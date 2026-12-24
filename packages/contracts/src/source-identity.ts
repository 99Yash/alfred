import { z } from "zod";
import { LOADABLE_INTEGRATION_SLUGS, type LoadableIntegrationSlug } from "./integrations";

/**
 * The one name of a source in every layer (ADR-0118 decision 2): the activity record, object
 * state, documents, and Context Search. A known MCP server resolves to its registry slug. A server
 * that the user added is named by its `mcp_servers.id`, never by the name it reports.
 *
 * The slug is a provider or a channel. An internal entry (`system`, `mcp`) is not a source, so the
 * parser refuses it (ADR-0141 decision 2: a Linear fact is `linear`, not `mcp`).
 */

declare const mcpServerIdBrand: unique symbol;

/** An `mcp_servers.id`. It stays the same across reconnects, so it can key stored rows. */
export type McpServerId = string & { readonly [mcpServerIdBrand]: true };

/** `createId("mcps")`: the prefix, `_`, then 12 of `[0-9a-z]`. */
const MCP_SERVER_ID_RE = /^mcps_[0-9a-z]{12}$/;

function isMcpServerId(value: string): value is McpServerId {
  return MCP_SERVER_ID_RE.test(value);
}

// Annotated, so a package that emits declarations can name the brand (TS4023).
const mcpServerIdSchema: z.ZodType<McpServerId, string> = z
  .string()
  .refine(isMcpServerId, { error: "not an mcp_servers id" });

/** The parser at every boundary that reads a stored source identity. */
export const sourceIdentitySchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("integration"), slug: z.enum(LOADABLE_INTEGRATION_SLUGS) })
    .strict()
    .readonly(),
  z
    .object({ kind: z.literal("custom_mcp"), serverId: mcpServerIdSchema })
    .strict()
    .readonly(),
]);

/** Derived from the parser, so a member that the parser does not accept cannot exist. */
export type SourceIdentity = z.infer<typeof sourceIdentitySchema>;

/**
 * The closed column that stores a source (ADR-0118 decision 2): a registry slug, or `custom_mcp`
 * with the server id in a second column. A CHECK requires that id only for `custom_mcp`.
 */
export type StoredSource = LoadableIntegrationSlug | "custom_mcp";

export const STORED_SOURCES: readonly StoredSource[] = [
  ...LOADABLE_INTEGRATION_SLUGS,
  "custom_mcp",
];

/**
 * The parser of the stored columns `source` and `mcp_server_id` (ADR-0118 decision 2). `null` when
 * the row has no source: only an `mcp` row that no fold touched since #1996 (ADR-0141 decision 11).
 * A value that the union does not hold throws, because the CHECKs on the table forbid it, so the
 * row is corrupt.
 */
export function parseStoredSourceIdentity(columns: {
  source: string | null;
  mcpServerId: string | null;
}): SourceIdentity | null {
  if (columns.source === null) return null;

  const parsed = sourceIdentitySchema.safeParse(
    columns.source === "custom_mcp"
      ? { kind: "custom_mcp", serverId: columns.mcpServerId }
      : { kind: "integration", slug: columns.source },
  );

  if (!parsed.success) {
    throw new Error(`[source-identity] stored source "${columns.source}" is not a source identity`);
  }

  return parsed.data;
}

/** The two columns of one source, for a writer. */
export function sourceIdentityColumns(source: SourceIdentity): {
  source: StoredSource;
  mcpServerId: McpServerId | null;
} {
  return source.kind === "integration"
    ? { source: source.slug, mcpServerId: null }
    : { source: "custom_mcp", mcpServerId: source.serverId };
}

/**
 * The account that gave the receipt of a fact (ADR-0118 decision 2, ADR-0141 decision 1). One
 * source can have two routes, for example the GitHub webhook and the GitHub MCP server, and the
 * account tells them apart (ADR-0141 decision 2).
 */
export const sourceAccountSchema = z.discriminatedUnion("kind", [
  /** `integration_credentials.account_id`: the provider's own id, as `documents.account_id`. */
  z
    .object({ kind: z.literal("credential"), accountId: z.string().min(1) })
    .strict()
    .readonly(),
  /** `mcp_connections.id`. */
  z
    .object({ kind: z.literal("mcp_connection"), connectionId: z.string().min(1) })
    .strict()
    .readonly(),
]);

export type SourceAccount = z.infer<typeof sourceAccountSchema>;

/** The parser of the two stored account columns. `null` when the row names no account. */
export function parseStoredSourceAccount(columns: {
  accountId: string | null;
  mcpConnectionId: string | null;
}): SourceAccount | null {
  if (columns.accountId !== null) return { kind: "credential", accountId: columns.accountId };

  return columns.mcpConnectionId === null
    ? null
    : { kind: "mcp_connection", connectionId: columns.mcpConnectionId };
}

/** The two columns of one account, for a writer. A CHECK allows at most one of them. */
export function sourceAccountColumns(account: SourceAccount): {
  accountId: string | null;
  mcpConnectionId: string | null;
} {
  return account.kind === "credential"
    ? { accountId: account.accountId, mcpConnectionId: null }
    : { accountId: null, mcpConnectionId: account.connectionId };
}
