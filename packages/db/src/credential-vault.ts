import type { SENSITIVE_LOG_PATHS } from "@alfred/contracts";
import { serverEnv } from "@alfred/env/server";
import { getTableName, type Column } from "drizzle-orm";
import {
  bindCredential,
  createCredentialVault,
  CredentialVaultError,
  type CredentialBinding,
  type CredentialVault,
  type SealedCredentialSecret,
} from "./credential-envelope";

export { createCredentialVault, CredentialVaultError } from "./credential-envelope";

import type * as schema from "./schemas";

export type {
  CredentialBinding,
  CredentialKeyRing,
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
 * The place of a sealed value, from its column and its row (#1872). Seal and open with it.
 * Each table that holds a sealed column makes its `id` in the client (`createId`), so the
 * id is known before the insert. A caller can still pass the wrong row: that value then
 * does not open, which reads as a dead grant.
 */
export function credentialBinding(
  column: SealedColumn,
  row: { readonly id: string; readonly userId: string },
): CredentialBinding {
  return bindCredential({
    table: getTableName(column.table),
    column: column.name,
    rowId: row.id,
    userId: row.userId,
  });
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
 * Whether a stored secret opens with a key in the ring at its own place. `false` for an
 * envelope under a key that is not in the ring (a rotation that dropped the key too early),
 * or for an envelope that fails authentication (a copy from another place): a dead grant.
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
