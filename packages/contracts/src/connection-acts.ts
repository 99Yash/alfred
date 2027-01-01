import type { CredentialProvider } from "./integrations";
import {
  parseStoredSourceIdentity,
  sourceIdentityColumns,
  STORED_SOURCES,
  type McpServerId,
  type SourceIdentity,
  type StoredSource,
} from "./source-identity";

/**
 * The acts that the user does on a connection in Alfred (ADR-0118 decision 1, amended 2027-01-01).
 * A provider sends an access notice for such an act, and this record says who did it
 * (docs/theory/triage.md, "Known acts"). A token refresh is not an act.
 */

/** A reconnect is a `connect`: the provider gives a new grant in both cases. */
export const CONNECTION_ACT_KINDS = ["connect", "disconnect"] as const;

export type ConnectionActKind = (typeof CONNECTION_ACT_KINDS)[number];

/**
 * - `done`: the grant was stored, or the credential was removed.
 * - `refused`: the provider sent an error and no code, for example when the user cancels.
 * - `failed`: Alfred could not finish it. The provider can still have made the grant.
 */
export const CONNECTION_ACT_OUTCOMES = ["done", "refused", "failed"] as const;

export type ConnectionActOutcome = (typeof CONNECTION_ACT_OUTCOMES)[number];

/**
 * The service that an act is on. A Google account is one connection for many sources (Gmail,
 * Calendar, and the others), so a connect of it names no single source.
 */
export type ConnectionActService = SourceIdentity | { readonly kind: "google_account" };

export type StoredConnectionActService = StoredSource | "google";

export const STORED_CONNECTION_ACT_SERVICES: readonly StoredConnectionActService[] = [
  ...STORED_SOURCES,
  "google",
];

/** The service of a connect that stores an `integration_credentials` row. */
export function credentialActService(provider: CredentialProvider): ConnectionActService {
  return provider === "google"
    ? { kind: "google_account" }
    : { kind: "integration", slug: provider };
}

interface ConnectionActServiceColumns {
  service: StoredConnectionActService;
  mcpServerId: McpServerId | null;
}

/** The two columns of one service, for a writer. */
export function connectionActServiceColumns(
  service: ConnectionActService,
): ConnectionActServiceColumns {
  if (service.kind === "google_account") return { service: "google", mcpServerId: null };

  const { source, mcpServerId } = sourceIdentityColumns(service);

  return { service: source, mcpServerId };
}

/** The parser of the two stored columns. A value that the union does not hold throws. */
export function parseConnectionActService(columns: {
  service: string;
  mcpServerId: string | null;
}): ConnectionActService {
  if (columns.service === "google") return { kind: "google_account" };

  const source = parseStoredSourceIdentity({
    source: columns.service,
    mcpServerId: columns.mcpServerId,
  });

  if (!source) throw new Error("[connection-acts] a stored act names no service");

  return source;
}
