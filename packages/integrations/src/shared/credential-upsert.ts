import type {
  AccountPersona,
  CredentialProvider,
  CredentialStatus,
  JsonObject,
} from "@alfred/contracts";
import type { DbRoot, DbTransaction } from "@alfred/db";
import { credentialBinding, credentialVault } from "@alfred/db/credential-vault";
import { createId, runAtomic } from "@alfred/db/helpers";
import { integrationCredentials } from "@alfred/db/schemas";
import { eq, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

/**
 * The one write path into `integration_credentials`. Package-private: `shared/index.ts` does not
 * export it, so a route goes through its provider's writer and that writer's required fields.
 */

/** How a reconnect writes `metadata`. The insert always writes the values as given. */
type CredentialMetadataWrite =
  | { readonly replace: JsonObject }
  /** Replace only `ownedKeys` and keep every other key (keys other writers own). */
  | { readonly ownedKeys: readonly string[]; readonly values: JsonObject };

export interface UpsertIntegrationCredentialArgs {
  userId: string;
  provider: CredentialProvider;
  accountId: string;
  accountLabel: string | null;
  accessToken: string;
  /** `null` writes NULL on a reconnect too. */
  refreshToken: string | null;
  expiresAt: Date | null;
  scopes: string[];
  metadata: CredentialMetadataWrite;
  /** Written on the insert and on a reconnect. Omit to leave the column alone. */
  installationId?: string | undefined;
  /** Fills the column only when it is NULL on a reconnect. Omit to leave the column alone. */
  persona?: AccountPersona | null | undefined;
}

/** A connect and a reconnect both leave the row usable. */
const CONNECTED_STATUS: CredentialStatus = "active";

/** The tokens sealed to one row (#1872). Each `seal` draws a fresh DEK and nonces. */
function sealTokens(args: UpsertIntegrationCredentialArgs, rowId: string) {
  const vault = credentialVault();
  const row = { id: rowId, userId: args.userId };

  return {
    accessToken: vault.seal(
      args.accessToken,
      credentialBinding(integrationCredentials.accessToken, row),
    ),
    refreshToken:
      args.refreshToken === null
        ? null
        : vault.seal(
            args.refreshToken,
            credentialBinding(integrationCredentials.refreshToken, row),
          ),
  };
}

/**
 * A reconnect of the same `(userId, provider, accountId)` updates the row in place and resets
 * `status` to `active`. A different account always gets its own row. `ex` is the caller's
 * transaction, or `db()` when the caller has none.
 *
 * The id is made here, so an insert seals the tokens to it. A reconnect keeps the old row id,
 * so the tokens are sealed to that id and written in the same transaction.
 */
export async function upsertIntegrationCredential(
  args: UpsertIntegrationCredentialArgs,
  ex: DbRoot | DbTransaction,
): Promise<{ id: string }> {
  const id = createId("intc");
  const insertMetadata = "replace" in args.metadata ? args.metadata.replace : args.metadata.values;

  // No tokens here: they are sealed to the row id, which a conflict decides.
  const updateSet: PgUpdateSetSource<typeof integrationCredentials> = {
    expiresAt: args.expiresAt,
    scopes: args.scopes,
    metadata: reconnectMetadata(args.metadata),
    status: CONNECTED_STATUS,
    accountLabel: args.accountLabel,
    lastRefreshedAt: new Date(),
    updatedAt: new Date(),
  };

  if (args.installationId !== undefined) {
    updateSet.installationId = args.installationId;
  }

  // Fill persona only when NULL, so a reconnect never overwrites a user override.
  if (args.persona !== undefined) {
    updateSet.persona = sql`COALESCE(${integrationCredentials.persona}, ${args.persona})`;
  }

  return runAtomic(ex, async (tx) => {
    const result = await tx
      .insert(integrationCredentials)
      .values({
        id,
        userId: args.userId,
        provider: args.provider,
        accountId: args.accountId,
        accountLabel: args.accountLabel,
        ...sealTokens(args, id),
        installationId: args.installationId ?? null,
        expiresAt: args.expiresAt,
        scopes: args.scopes,
        metadata: insertMetadata,
        status: CONNECTED_STATUS,
        persona: args.persona ?? null,
      })
      .onConflictDoUpdate({
        target: [
          integrationCredentials.userId,
          integrationCredentials.provider,
          integrationCredentials.accountId,
        ],
        set: updateSet,
      })
      .returning({ id: integrationCredentials.id });

    const row = result[0];

    if (!row) throw new Error(`[${args.provider}.credentials] upsert returned no row`);

    if (row.id !== id) {
      await tx
        .update(integrationCredentials)
        .set(sealTokens(args, row.id))
        .where(eq(integrationCredentials.id, row.id));
    }

    return { id: row.id };
  });
}

function reconnectMetadata(write: CredentialMetadataWrite) {
  if ("replace" in write) return write.replace;

  const ownedKeys = sql.join(
    write.ownedKeys.map((key) => sql`${key}`),
    sql`, `,
  );

  return sql`(${integrationCredentials.metadata} - ARRAY[${ownedKeys}]::text[]) || ${JSON.stringify(write.values)}::jsonb`;
}
