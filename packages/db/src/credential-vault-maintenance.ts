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
  /** Token fields still in plaintext. The pass seals them only with `sealPlaintext`. */
  plaintext: number;
  /** Sealed token fields that do not open with the key ring at their own row. */
  unopenable: number;
  /** Fields that open but are `acv1` or under a previous key, so the pass must seal them again. */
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

/** `check`: count only. `convert`: seal stale values, and plaintext only when `sealPlaintext`. */
type PassMode =
  | { readonly kind: "check" }
  | {
      readonly kind: "convert";
      readonly sealPlaintext: boolean;
      readonly stopOnUnopenable: boolean;
    };

type TablePass = (
  tx: DbTransaction,
  vault: CredentialVault,
  mode: PassMode,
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
 * Seal each stale field again with the current key at its own row, or only count it in `check`.
 * A plaintext field is sealed only with `sealPlaintext`: a person with write access to the
 * database can plant a value, and the pass would seal it as a valid one. A field that does not
 * open cannot be sealed again. It stops a writing pass with `stopOnUnopenable`. Otherwise the
 * pass leaves it, and the check after the pass counts it.
 */
function sealedTable<Field extends string>(spec: SealedTable<Field>): TablePass {
  return async (tx, vault, mode) => {
    const checkOnly = mode.kind === "check";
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
          if (mode.kind === "convert" && mode.stopOnUnopenable) {
            throw new CredentialVaultError(
              "unopenable_remaining",
              "a persisted envelope does not open with the key ring at its own row. Add the key that sealed it to OAUTH_CREDENTIAL_KEK_PREVIOUS, or clear the field",
            );
          }

          report.unopenable += 1;
          continue;
        }

        if (mode.kind === "check") {
          report[classified.state] += 1;
          continue;
        }

        if (classified.state === "plaintext" && !mode.sealPlaintext) continue;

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
 * The tables that the boot gate checks. The gate opens only these values. A plaintext value or
 * a value that does not open in one of them stops the boot. This includes an `acv2` value that a
 * call site sealed with the binding of the wrong row. An MCP secret that does not open is a dead
 * grant: the provider clears it on read, so the gate does not read the MCP tables.
 */
const BOOT_GATED_TABLES = [
  "account",
  "integration_credentials",
] as const satisfies readonly SealedTableName[];

/**
 * The mode of a writing pass for one table. A value that does not open stops the pass only in a
 * boot-gated table. In an MCP table it is a dead grant at runtime, so the pass leaves it.
 */
function convertMode(table: SealedTableName, sealPlaintext: boolean): PassMode {
  return {
    kind: "convert",
    sealPlaintext,
    stopOnUnopenable: BOOT_GATED_TABLES.some((gated) => gated === table),
  };
}

/** One table after another, in one transaction. The tables lock in this order. */
async function runPass(
  tx: DbTransaction,
  vault: CredentialVault,
  mode: { readonly kind: "check" } | { readonly kind: "convert"; readonly sealPlaintext: boolean },
  tables: readonly SealedTableName[] = SEALED_TABLE_NAMES,
): Promise<SealedTableReport[]> {
  const reports: SealedTableReport[] = [];

  for (const table of tables) {
    const tableMode = mode.kind === "check" ? mode : convertMode(table, mode.sealPlaintext);
    reports.push({ table, ...(await SEALED_TABLES[table](tx, vault, tableMode)) });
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
 * Seal `acv1` and previous-key envelopes again as `acv2` under the current key, bound to their
 * rows, in one transaction. Then count what is left. Plaintext is sealed only with
 * `sealPlaintext`. The writing pass locks each row, so a writer waits for it and does not lose
 * a refresh.
 */
export async function encryptPersistedOAuthCredentials(options?: {
  checkOnly?: boolean;
  sealPlaintext?: boolean;
}): Promise<CredentialBackfillResult> {
  const checkOnly = options?.checkOnly === true;
  const sealPlaintext = options?.sealPlaintext === true;
  const vault = credentialVault();

  return db().transaction(async (tx) => {
    const written = checkOnly
      ? undefined
      : await runPass(tx, vault, { kind: "convert", sealPlaintext });

    const verified = await runPass(tx, vault, { kind: "check" });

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
 * not open with the key ring at its row. A stale envelope still opens, so it does not stop the
 * boot. The gate reads only {@link BOOT_GATED_TABLES}.
 */
export async function assertPersistedCredentialsSealed(): Promise<void> {
  const vault = credentialVault();

  const tables = await db().transaction(async (tx) =>
    runPass(tx, vault, { kind: "check" }, BOOT_GATED_TABLES),
  );

  const plaintextRemaining = total(tables, "plaintext", BOOT_GATED_TABLES);
  const unopenableRemaining = total(tables, "unopenable", BOOT_GATED_TABLES);

  if (plaintextRemaining > 0) {
    throw new CredentialVaultError(
      "plaintext_remaining",
      `${plaintextRemaining} token field(s) are not sealed. If each one is a real provider token, stop all writers and run the backfill with --seal-plaintext. Otherwise clear it`,
    );
  }

  if (unopenableRemaining > 0) {
    throw new CredentialVaultError(
      "unopenable_remaining",
      `${unopenableRemaining} sealed token field(s) do not open with the key ring at their own row: a call site sealed with the binding of the wrong row, a rotation dropped a previous key too early, the key is wrong, or a value was copied from another row`,
    );
  }
}
