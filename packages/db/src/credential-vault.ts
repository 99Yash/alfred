import type { SENSITIVE_LOG_PATHS } from "@alfred/contracts";
import { serverEnv } from "@alfred/env/server";
import type { Column } from "drizzle-orm";
import {
  CredentialBinding,
  createCredentialVault,
  CredentialVaultError,
  type CredentialSlot,
  type CredentialVault,
  type SealedCredentialSecret,
} from "./credential-envelope";
import { account } from "./schema/auth";
import { integrationCredentials } from "./schema/integrations";
import {
  mcpApiKeyCredentials,
  mcpOauthAuthorizationAttempts,
  mcpOauthCredentials,
} from "./schema/mcp";

export { createCredentialVault, CredentialVaultError } from "./credential-envelope";

import type * as schema from "./schemas";

export type {
  CredentialBinding,
  CredentialKeyRing,
  CredentialSlot,
  CredentialVault,
  SealedCredentialSecret,
} from "./credential-envelope";

/** Each column key that holds a {@link SealedCredentialSecret}, across every table in the schema. */
type SealedColumnKey = {
  [Export in keyof typeof schema]: (typeof schema)[Export] extends {
    readonly _: { readonly columns: infer Columns };
  }
    ? {
        [Key in keyof Columns]: Columns[Key] extends { readonly _: { readonly data: infer Data } }
          ? [Data] extends [SealedCredentialSecret]
            ? Key
            : never
          : never;
      }[keyof Columns]
    : never;
}[keyof typeof schema];

type SealedColumnKeyMissingFromLogRedaction = Exclude<
  SealedColumnKey,
  (typeof SENSITIVE_LOG_PATHS)[number]
>;

/**
 * Compile-time gate (#1870, ADR-0038): code that opens a sealed column often logs the value
 * under the column key. So each sealed column key must be in `SENSITIVE_LOG_PATHS`. A new
 * sealed column without an entry fails here and names the key.
 */
const SEALED_COLUMN_KEYS_ARE_REDACTED: [SealedColumnKeyMissingFromLogRedaction] extends [never]
  ? true
  : {
      readonly "Add each sealed column key to SENSITIVE_LOG_PATHS": SealedColumnKeyMissingFromLogRedaction;
    } = true;

void SEALED_COLUMN_KEYS_ARE_REDACTED;

/** OAuth token fields on `account`. The adapter and the boot gate must share this one list. */
export const ACCOUNT_SECRET_FIELDS = ["accessToken", "refreshToken", "idToken"] as const;

export type AccountSecretField = (typeof ACCOUNT_SECRET_FIELDS)[number];

/** Sealed columns on `mcp_oauth_credentials`. The provider read and the alert read share this list. */
export const MCP_OAUTH_SECRET_FIELDS = [
  "clientSecret",
  "accessToken",
  "refreshToken",
  "idToken",
] as const;

/** A Drizzle column that holds a {@link SealedCredentialSecret}. */
export type SealedColumn = Column & { readonly _: { readonly data: SealedCredentialSecret } };

/**
 * The fixed slot of each sealed column (#1872). An `acv2` AAD holds the slot, not the schema
 * name, so a rename or a move of a table or a column does not break the stored values. Never
 * change a slot string here: each stored `acv2` value authenticates it. A new sealed column
 * needs an entry. `credentialBinding` throws `missing_binding` for a column with no entry.
 */
const CREDENTIAL_SLOTS: ReadonlyMap<SealedColumn, CredentialSlot> = new Map<
  SealedColumn,
  CredentialSlot
>([
  [account.accessToken, { table: "account", column: "access_token" }],
  [account.refreshToken, { table: "account", column: "refresh_token" }],
  [account.idToken, { table: "account", column: "id_token" }],
  [
    integrationCredentials.accessToken,
    { table: "integration_credentials", column: "access_token" },
  ],
  [
    integrationCredentials.refreshToken,
    { table: "integration_credentials", column: "refresh_token" },
  ],
  [mcpOauthCredentials.clientSecret, { table: "mcp_oauth_credentials", column: "client_secret" }],
  [mcpOauthCredentials.accessToken, { table: "mcp_oauth_credentials", column: "access_token" }],
  [mcpOauthCredentials.refreshToken, { table: "mcp_oauth_credentials", column: "refresh_token" }],
  [mcpOauthCredentials.idToken, { table: "mcp_oauth_credentials", column: "id_token" }],
  [mcpApiKeyCredentials.secret, { table: "mcp_api_key_credentials", column: "secret" }],
  [
    mcpOauthAuthorizationAttempts.codeVerifier,
    { table: "mcp_oauth_authorization_attempts", column: "code_verifier" },
  ],
]);

/**
 * The binding of a sealed value, from its column and its row (#1872). Seal and open with it.
 * Each table that holds a sealed column makes its `id` in the client (`createId`), so the
 * id is known before the insert. The compiler cannot see a binding of the wrong row. An
 * `acv2` value sealed with it does not open at its real row. In `account` and
 * `integration_credentials`, the boot gate then refuses to start. In the MCP tables, the
 * value reads as a dead grant.
 */
export function credentialBinding(
  column: SealedColumn,
  row: { readonly id: string; readonly userId: string },
): CredentialBinding {
  const slot = CREDENTIAL_SLOTS.get(column);

  if (slot === undefined) {
    throw new CredentialVaultError("missing_binding", "the column has no credential slot");
  }

  return CredentialBinding.bind(slot, { rowId: row.id, userId: row.userId });
}

let vault: CredentialVault | undefined;

/**
 * The production vault. No default key and no plaintext fallback. It seals with
 * `OAUTH_CREDENTIAL_KEK` and also opens with each key in `OAUTH_CREDENTIAL_KEK_PREVIOUS`.
 */
export function credentialVault(): CredentialVault {
  if (vault) return vault;
  const env = serverEnv();

  vault = createCredentialVault({
    current: Buffer.from(env.OAUTH_CREDENTIAL_KEK, "base64url"),
    previous: env.OAUTH_CREDENTIAL_KEK_PREVIOUS.map((key) => Buffer.from(key, "base64url")),
  });

  return vault;
}

/**
 * Whether a stored secret opens with a key in the ring at its binding. `false` for an envelope
 * under a key that is not in the ring (a rotation that dropped the key too early), or for an
 * envelope that fails authentication: a dead grant. An `acv2` value at another row fails
 * authentication. An `acv1` value has no binding, so a copy at another row still opens here.
 * Any other vault failure still throws. `null` (no secret stored) opens.
 */
export function opensWithKeyRing(
  keyVault: CredentialVault,
  sealed: SealedCredentialSecret | null,
  binding: CredentialBinding,
): boolean {
  if (sealed === null) return true;

  try {
    keyVault.open(sealed, binding);

    return true;
  } catch (error) {
    if (
      error instanceof CredentialVaultError &&
      (error.failure === "unknown_key" || error.failure === "authentication_failed")
    ) {
      return false;
    }

    throw error;
  }
}
