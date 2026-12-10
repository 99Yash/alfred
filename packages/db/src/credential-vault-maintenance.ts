import { keyGuard } from "@alfred/contracts";
import { eq } from "drizzle-orm";
import { db, type DbTransaction } from "./index";
import { account } from "./schema/auth";
import { integrationCredentials } from "./schema/integrations";
import {
  mcpApiKeyCredentials,
  mcpOauthAuthorizationAttempts,
  mcpOauthCredentials,
} from "./schema/mcp";
import {
  ACCOUNT_SECRET_FIELDS,
  credentialBinding,
  credentialVault,
  CredentialVaultError,
  MCP_OAUTH_SECRET_FIELDS,
  type CredentialBinding,
  type CredentialVault,
  type SealedColumn,
  type SealedCredentialSecret,
} from "./credential-vault";

/** What one pass found in one table. */
export interface SealedTableReport {
  table: SealedTableName;
  rowsUpdated: number;
  /** Token fields still in plaintext. */
  plaintext: number;
  /** Sealed token fields that do not open with the key ring at their own row. */
  unopenable: number;
  /** Fields that open but are not the version `seal` writes, or are under a previous key. The pass seals them again. */
  stale: number;
}

export interface CredentialBackfillResult {
  tables: readonly SealedTableReport[];
  plaintextRemaining: number;
  unopenableRemaining: number;
  staleRemaining: number;
}

type PersistedTokenState =
  | { readonly state: "plaintext"; readonly plaintext: string }
  | { readonly state: "stale"; readonly plaintext: string }
  | { readonly state: "current" }
  | { readonly state: "unopenable" };

/** Includes bare `string`, because old plaintext rows do not match the sealed Drizzle column type. */
type PersistedToken = string | SealedCredentialSecret | null;

type SealedRow<Field extends string> = { readonly id: string; readonly userId: string } & Readonly<
  Record<Field, PersistedToken>
>;

/** One table with sealed columns. `read` locks the rows when the pass writes. */
interface SealedTable<Field extends string> {
  readonly fields: readonly Field[];
  readonly columns: Readonly<Record<Field, SealedColumn>>;
  read(tx: DbTransaction, lock: boolean): Promise<ReadonlyArray<SealedRow<Field>>>;
  write(
    tx: DbTransaction,
    id: string,
    pending: Partial<Record<Field, SealedCredentialSecret>>,
  ): Promise<void>;
}

type TableCounts = Omit<SealedTableReport, "table">;

type TablePass = (
  tx: DbTransaction,
  vault: CredentialVault,
  checkOnly: boolean,
) => Promise<TableCounts>;

function classifyPersisted(
  value: string | SealedCredentialSecret,
  binding: CredentialBinding,
  vault: CredentialVault,
): PersistedTokenState {
  if (!vault.isSealed(value)) return { state: "plaintext", plaintext: value };

  let plaintext: string;

  try {
    plaintext = vault.open(value, binding);
  } catch {
    return { state: "unopenable" };
  }

  return vault.isCurrent(value) ? { state: "current" } : { state: "stale", plaintext };
}

/**
 * Seal each plaintext or stale field with the current key at its own row, or only count them
 * when `checkOnly`. A field that does not open stops a writing pass: it cannot be sealed again.
 */
function sealedTable<Field extends string>(spec: SealedTable<Field>): TablePass {
  return async (tx, vault, checkOnly) => {
    const report: TableCounts = { rowsUpdated: 0, plaintext: 0, unopenable: 0, stale: 0 };

    for (const row of await spec.read(tx, !checkOnly)) {
      const pending: Partial<Record<Field, SealedCredentialSecret>> = {};

      for (const field of spec.fields) {
        const value = row[field];

        if (value === null) continue;
        const binding = credentialBinding(spec.columns[field], row);
        const classified = classifyPersisted(value, binding, vault);

        if (classified.state === "current") continue;

        if (classified.state === "unopenable") {
          if (!checkOnly) {
            throw new CredentialVaultError(
              "unopenable_remaining",
              "a persisted envelope does not open with the key ring at its own row. Add the key that sealed it to OAUTH_CREDENTIAL_KEK_PREVIOUS, or clear the field",
            );
          }

          report.unopenable += 1;
          continue;
        }

        if (checkOnly) {
          report[classified.state] += 1;
          continue;
        }

        pending[field] = vault.seal(classified.plaintext, binding);
      }

      if (Object.keys(pending).length === 0) continue;
      await spec.write(tx, row.id, pending);
      report.rowsUpdated += 1;
    }

    return report;
  };
}

/** Every table with a sealed column. A new sealed column needs an entry here. */
const SEALED_TABLES = {
  account: sealedTable({
    fields: ACCOUNT_SECRET_FIELDS,
    columns: account,
    read: async (tx, lock) => {
      const query = tx
        .select({
          id: account.id,
          userId: account.userId,
          accessToken: account.accessToken,
          refreshToken: account.refreshToken,
          idToken: account.idToken,
        })
        .from(account);

      return lock ? query.for("update") : query;
    },
    write: async (tx, id, pending) => {
      await tx.update(account).set(pending).where(eq(account.id, id));
    },
  }),
  integration_credentials: sealedTable({
    fields: ["accessToken", "refreshToken"],
    columns: integrationCredentials,
    read: async (tx, lock) => {
      const query = tx
        .select({
          id: integrationCredentials.id,
          userId: integrationCredentials.userId,
          accessToken: integrationCredentials.accessToken,
          refreshToken: integrationCredentials.refreshToken,
        })
        .from(integrationCredentials);

      return lock ? query.for("update") : query;
    },
    write: async (tx, id, pending) => {
      await tx.update(integrationCredentials).set(pending).where(eq(integrationCredentials.id, id));
    },
  }),
  mcp_oauth_credentials: sealedTable({
    fields: MCP_OAUTH_SECRET_FIELDS,
    columns: mcpOauthCredentials,
    read: async (tx, lock) => {
      const query = tx
        .select({
          id: mcpOauthCredentials.id,
          userId: mcpOauthCredentials.userId,
          clientSecret: mcpOauthCredentials.clientSecret,
          accessToken: mcpOauthCredentials.accessToken,
          refreshToken: mcpOauthCredentials.refreshToken,
          idToken: mcpOauthCredentials.idToken,
        })
        .from(mcpOauthCredentials);

      return lock ? query.for("update") : query;
    },
    write: async (tx, id, pending) => {
      await tx.update(mcpOauthCredentials).set(pending).where(eq(mcpOauthCredentials.id, id));
    },
  }),
  mcp_api_key_credentials: sealedTable({
    fields: ["secret"],
    columns: mcpApiKeyCredentials,
    read: async (tx, lock) => {
      const query = tx
        .select({
          id: mcpApiKeyCredentials.id,
          userId: mcpApiKeyCredentials.userId,
          secret: mcpApiKeyCredentials.secret,
        })
        .from(mcpApiKeyCredentials);

      return lock ? query.for("update") : query;
    },
    write: async (tx, id, pending) => {
      await tx.update(mcpApiKeyCredentials).set(pending).where(eq(mcpApiKeyCredentials.id, id));
    },
  }),
  mcp_oauth_authorization_attempts: sealedTable({
    fields: ["codeVerifier"],
    columns: mcpOauthAuthorizationAttempts,
    read: async (tx, lock) => {
      const query = tx
        .select({
          id: mcpOauthAuthorizationAttempts.id,
          userId: mcpOauthAuthorizationAttempts.userId,
          codeVerifier: mcpOauthAuthorizationAttempts.codeVerifier,
        })
        .from(mcpOauthAuthorizationAttempts);

      return lock ? query.for("update") : query;
    },
    write: async (tx, id, pending) => {
      await tx
        .update(mcpOauthAuthorizationAttempts)
        .set(pending)
        .where(eq(mcpOauthAuthorizationAttempts.id, id));
    },
  }),
} satisfies Record<string, TablePass>;

type SealedTableName = keyof typeof SEALED_TABLES;

const isSealedTableName = keyGuard(SEALED_TABLES);

const SEALED_TABLE_NAMES = Object.keys(SEALED_TABLES).filter(isSealedTableName);

/**
 * The tables the boot gate checks. An MCP secret that does not open is a dead grant: the
 * provider clears it on read, so it does not stop the boot.
 */
const BOOT_GATED_TABLES = [
  "account",
  "integration_credentials",
] as const satisfies readonly SealedTableName[];

/** One table after another, in one transaction. */
async function runPass(
  tx: DbTransaction,
  vault: CredentialVault,
  checkOnly: boolean,
): Promise<SealedTableReport[]> {
  const reports: SealedTableReport[] = [];

  for (const table of SEALED_TABLE_NAMES) {
    reports.push({ table, ...(await SEALED_TABLES[table](tx, vault, checkOnly)) });
  }

  return reports;
}

function total(
  reports: readonly SealedTableReport[],
  key: Exclude<keyof SealedTableReport, "table">,
  tables: readonly SealedTableName[] = SEALED_TABLE_NAMES,
): number {
  return reports
    .filter((report) => tables.includes(report.table))
    .reduce((sum, report) => sum + report[key], 0);
}

/**
 * Seal plaintext tokens, and seal stale envelopes again under the current key in the version
 * that `seal` writes, in one transaction. Then count what is left. The writing pass locks each row,
 * so a writer waits for it and does not lose a refresh.
 */
export async function encryptPersistedOAuthCredentials(options?: {
  checkOnly?: boolean;
}): Promise<CredentialBackfillResult> {
  const checkOnly = options?.checkOnly === true;
  const vault = credentialVault();

  return db().transaction(async (tx) => {
    const written = checkOnly ? undefined : await runPass(tx, vault, false);
    const verified = await runPass(tx, vault, true);

    const tables = verified.map((report) => ({
      ...report,
      rowsUpdated: written?.find((entry) => entry.table === report.table)?.rowsUpdated ?? 0,
    }));

    return {
      tables,
      plaintextRemaining: total(tables, "plaintext"),
      unopenableRemaining: total(tables, "unopenable"),
      staleRemaining: total(tables, "stale"),
    };
  });
}

/**
 * Refuse to start if an `account` or `integration_credentials` token is plaintext or does
 * not open with the key ring. A stale envelope still opens, so it does not stop the boot.
 */
export async function assertPersistedCredentialsSealed(): Promise<void> {
  const { tables } = await encryptPersistedOAuthCredentials({ checkOnly: true });
  const plaintextRemaining = total(tables, "plaintext", BOOT_GATED_TABLES);
  const unopenableRemaining = total(tables, "unopenable", BOOT_GATED_TABLES);

  if (plaintextRemaining > 0) {
    throw new CredentialVaultError(
      "plaintext_remaining",
      `${plaintextRemaining} token field(s) are not sealed. Run the backfill with all writers stopped`,
    );
  }

  if (unopenableRemaining > 0) {
    throw new CredentialVaultError(
      "unopenable_remaining",
      `${unopenableRemaining} sealed token field(s) do not open with the key ring at their own row: the key is wrong, a rotation dropped a previous key too early, or a value was copied from another row`,
    );
  }
}
