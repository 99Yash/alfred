import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { closeConnections, db, rowsFromExecute } from "@alfred/db";
import {
  type ACCOUNT_SECRET_FIELDS,
  createCredentialVault,
  credentialBinding,
  credentialVault,
  CredentialVaultError,
} from "@alfred/db/credential-vault";
import {
  assertPersistedCredentialsSealed,
  encryptPersistedOAuthCredentials,
  type CredentialBackfillResult,
} from "@alfred/db/credential-vault-maintenance";
import { createId } from "@alfred/db/helpers";
import { account, integrationCredentials, user } from "@alfred/db/schemas";
import { upsertGithubCredential } from "../src/github/index";
import { getFreshAccessToken, upsertCredential } from "../src/google/index";
import { upsertBearerCredential } from "../src/shared/index";
import { eq, inArray, sql } from "drizzle-orm";
import { dbBackedSkip } from "./support/db-backed";
import { z } from "zod";
import { listCredentials } from "../src/google/credentials";
import { getActiveBearerCredential } from "../src/shared/credentials";

/**
 * After each write, the column holds an envelope and the public read returns the original token.
 * Each case also reads the raw column, because a no-op vault would pass a read through the same module.
 */

const SKIP = dbBackedSkip("database");

function ensureCredentialTestEnv(): void {
  process.env.REDIS_URL ??= "redis://localhost:6379"; // drift-ok: seeds a fixture value, does not gate a suite
  process.env.BETTER_AUTH_SECRET ??= "test-secret-that-is-at-least-32-characters";
  process.env.BETTER_AUTH_URL ??= "http://localhost:3001";
  process.env.ALFRED_ALLOWED_EMAIL ??= "test@example.test";
  process.env.RESEND_API_KEY ??= "test";
  process.env.RESEND_FROM_EMAIL ??= "test@example.test";
  process.env.CLOUDFLARE_AI_GATEWAY_TOKEN ??= "test-cf-token";
  process.env.CLOUDFLARE_ACCOUNT_ID ??= "test-cf-account";
  process.env.CLOUDFLARE_GATEWAY_ID ??= "test-cf-gateway";
  process.env.GOOGLE_OAUTH_CLIENT_ID ??= "test";
  process.env.GOOGLE_OAUTH_CLIENT_SECRET ??= "test";
  process.env.GOOGLE_OAUTH_REDIRECT_URI ??= "http://localhost:3001/google/callback";
  process.env.GITHUB_APP_ID ??= "test";
  process.env.GITHUB_APP_SLUG ??= "test";
  process.env.GITHUB_APP_CLIENT_ID ??= "test";
  process.env.GITHUB_APP_CLIENT_SECRET ??= "test";
  process.env.GITHUB_APP_PRIVATE_KEY ??= "test";
  process.env.GITHUB_WEBHOOK_SECRET ??= "test";
  process.env.GITHUB_APP_REDIRECT_URI ??= "http://localhost:3001/github/callback";
  // The vault has no default key.
  process.env.OAUTH_CREDENTIAL_KEK ??= Buffer.from(
    "0123456789abcdef0123456789abcdef",
    "utf8",
  ).toString("base64url");
}

/** Open an `integration_credentials` token at its own row and owner (#1872). */
function openIntegration(
  field: "accessToken" | "refreshToken",
  row: { id: string; userId: string; accessToken: unknown; refreshToken: unknown },
): string {
  return credentialVault().open(row[field], credentialBinding(integrationCredentials[field], row));
}

type AccountSecretField = (typeof ACCOUNT_SECRET_FIELDS)[number];

type SealedTableName = CredentialBackfillResult["tables"][number]["table"];

/** Open an `account` token at its own row and owner (#1872). */
function openAccount(
  field: AccountSecretField,
  row: { id: string; userId: string } & Record<AccountSecretField, unknown>,
): string {
  return credentialVault().open(row[field], credentialBinding(account[field], row));
}

function rowsUpdated(result: CredentialBackfillResult, table: SealedTableName): number {
  return result.tables.find((report) => report.table === table)?.rowsUpdated ?? 0;
}

/** Seeded `user` rows for teardown. A leaked row draws real cron LLM work and email. */
const seededUserIds: string[] = [];

async function seedUser(prefix: string): Promise<string> {
  const userId = `${prefix}-${randomUUID()}`;
  await db()
    .insert(user)
    .values({ id: userId, name: "Vault Test", email: `${userId}@example.test` });
  seededUserIds.push(userId);

  return userId;
}

/** Read the columns straight out of Postgres, bypassing every owner module. */
async function rawIntegrationTokens(credentialId: string) {
  const rows = await db()
    .select({
      id: integrationCredentials.id,
      userId: integrationCredentials.userId,
      accessToken: integrationCredentials.accessToken,
      refreshToken: integrationCredentials.refreshToken,
    })
    .from(integrationCredentials)
    .where(eq(integrationCredentials.id, credentialId));

  const row = rows[0];
  assert.ok(row, "expected the credential row to exist");

  return row;
}

// One teardown for the file: a second `closeConnections()` would run against an
// already-ended pool. The seeded-user delete runs FIRST, for the same reason —
// once the pool is closed there is no connection left to clean up with.
//
// Deleting the `user` row is enough on its own: every child table refers to it
// with `ON DELETE CASCADE`, so the accounts and credentials each case seeds go
// with it. An empty list (the skipped-suite case) issues no query at all.
after(async () => {
  try {
    if (seededUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, seededUserIds));
    }
  } finally {
    await closeConnections();
  }
});

describe("credential persistence is sealed at rest (DB-backed)", { skip: SKIP }, () => {
  // Prove the pool actually reached the database `DATABASE_URL` names, so a
  // green DB-backed run cannot be one that silently skipped or connected to the
  // wrong database. The campaign's isolated `alfred_c2` is confirmed at phase
  // time by pointing `DATABASE_URL` at it; asserting a fixed name here would
  // instead break CI (`alfred_ci`) and every contributor running against
  // `alfred`.
  test("the DB-backed suite connected to the database DATABASE_URL names", async () => {
    ensureCredentialTestEnv();
    const databaseUrl = process.env.DATABASE_URL; // drift-ok: asserts which database the suite reached; dbBackedSkip already gated it
    assert.ok(databaseUrl, "DATABASE_URL must be set for the DB-backed suite");
    const configured = new URL(databaseUrl).pathname.replace(/^\//, "");

    const rows = rowsFromExecute(
      await db().execute(sql`select current_database()`),
      z.object({ current_database: z.string() }),
    );

    assert.equal(rows[0]?.current_database, configured);
  });

  test("google: connect, read, and refresh all keep the column sealed", async () => {
    ensureCredentialTestEnv();
    const vault = credentialVault();
    const userId = await seedUser("test-vault-google");
    const accountId = randomUUID();

    const { id } = await upsertCredential({
      userId,
      accountId,
      accessToken: "ya29.first-access",
      refreshToken: "1//first-refresh",
      expiresAt: new Date(Date.now() + 3_600_000),
      scopes: ["scope:a"],
    });

    let raw = await rawIntegrationTokens(id);
    assert.ok(vault.isSealed(raw.accessToken), "access_token reached Postgres unsealed");
    assert.ok(vault.isSealed(raw.refreshToken), "refresh_token reached Postgres unsealed");
    assert.notEqual(raw.accessToken, "ya29.first-access");
    // The two secrets must not share an envelope or a nonce.
    assert.notEqual(raw.accessToken, raw.refreshToken);
    // The public function still hands back the token the caller supplied.
    assert.equal(await getFreshAccessToken(id), "ya29.first-access");

    // A re-connect replaces the row in place and must not regress to plaintext.
    await upsertCredential({
      userId,
      accountId,
      accessToken: "ya29.second-access",
      refreshToken: "1//second-refresh",
      expiresAt: new Date(Date.now() + 3_600_000),
      scopes: ["scope:b"],
    });
    raw = await rawIntegrationTokens(id);
    assert.ok(vault.isSealed(raw.accessToken));
    assert.equal(await getFreshAccessToken(id), "ya29.second-access");

    // Expire it and let the refresh path write the new token back.
    await db()
      .update(integrationCredentials)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(integrationCredentials.id, id));

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          access_token: "ya29.refreshed",
          expires_in: 3600,
          token_type: "Bearer",
          scope: "scope:c",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    try {
      assert.equal(await getFreshAccessToken(id), "ya29.refreshed");
    } finally {
      globalThis.fetch = originalFetch;
    }

    raw = await rawIntegrationTokens(id);
    assert.ok(vault.isSealed(raw.accessToken), "the refresh write-back bypassed the vault");
    assert.notEqual(
      raw.accessToken,
      "ya29.refreshed",
      "the column must not equal the refreshed plaintext",
    );
    assert.equal(openIntegration("accessToken", raw), "ya29.refreshed");
  });

  test("google: listCredentials reports connectedness without moving ciphertext", async () => {
    ensureCredentialTestEnv();
    const userId = await seedUser("test-vault-google-list");

    const { id } = await upsertCredential({
      userId,
      accountId: randomUUID(),
      accountLabel: "listed@example.test",
      accessToken: "ya29.listed",
      refreshToken: "1//listed",
      expiresAt: new Date(Date.now() + 3_600_000),
      scopes: ["scope:a"],
    });

    const listed = await listCredentials(userId, "google");
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, id);
    assert.equal(listed[0]?.accountLabel, "listed@example.test");
    // The summary type carries no token field at all, which is the point: the
    // refresh-token presence test is answered in SQL.
    assert.ok(!("accessToken" in (listed[0] ?? {})));
    assert.ok(!("refreshToken" in (listed[0] ?? {})));
  });

  test("github: the row seals a placeholder and stores no user token", async () => {
    ensureCredentialTestEnv();
    const vault = credentialVault();
    const userId = await seedUser("test-vault-github");

    const { id } = await upsertGithubCredential({
      userId,
      accountId: randomUUID(),
      accountLabel: "99Yash",
      installationId: "12345",
      scopes: [],
    });

    const raw = await rawIntegrationTokens(id);
    assert.ok(vault.isSealed(raw.accessToken));
    // The GitHub MCP connection holds the App user grant, so this row holds no token (ADR-0125).
    assert.equal(raw.refreshToken, null);
    assert.equal(openIntegration("accessToken", raw), "ghu_placeholder_12345");
  });

  test("shared bearer: a Vercel-style token is sealed and read back", async () => {
    ensureCredentialTestEnv();
    const vault = credentialVault();
    const userId = await seedUser("test-vault-bearer");

    const { id } = await upsertBearerCredential({
      userId,
      provider: "vercel",
      accountId: randomUUID(),
      accountLabel: "workspace",
      // A Vercel team token is broadly scoped, which is why this row
      // is the worst one to leak.
      accessToken: "vercel-workspace-token",
    });

    const raw = await rawIntegrationTokens(id);
    assert.ok(vault.isSealed(raw.accessToken));
    assert.notEqual(raw.accessToken, "vercel-workspace-token");

    const active = await getActiveBearerCredential(userId, "vercel");
    assert.equal(active.id, id);
    assert.equal(active.accessToken, "vercel-workspace-token");
  });
});

describe("credential backfill (DB-backed)", { skip: SKIP }, () => {
  test("converts all five columns, is idempotent, and reports honestly", async () => {
    ensureCredentialTestEnv();
    const userId = await seedUser("test-vault-backfill");

    // Seed plaintext the way the pre-#453 code did: straight into the columns,
    // bypassing every owner module.
    const [seededAccount] = await db()
      .insert(account)
      .values({
        accountId: randomUUID(),
        providerId: "google",
        userId,
        // Raw SQL parameters, as for `integration_credentials` below: the brand refuses plaintext.
        accessToken: sql`${"plain-account-access"}`,
        refreshToken: sql`${"plain-account-refresh"}`,
        idToken: sql`${"plain-account-id"}`,
      })
      .returning({ id: account.id });

    assert.ok(seededAccount);

    const [seededIntegration] = await db()
      .insert(integrationCredentials)
      .values({
        userId,
        provider: "google",
        accountId: randomUUID(),
        // The raw SQL parameter IS the point: this is the pre-#453 plaintext shape the brand
        // now refuses, reproduced on purpose so the backfill has work to do.
        accessToken: sql`${"plain-integration-access"}`,
        refreshToken: sql`${"plain-integration-refresh"}`,
        expiresAt: new Date(Date.now() + 3_600_000),
        scopes: [],
      })
      .returning({ id: integrationCredentials.id });

    assert.ok(seededIntegration);

    // A row with a NULL refresh token proves nullable columns are left alone
    // rather than sealed into the string "null".
    const [nullableIntegration] = await db()
      .insert(integrationCredentials)
      .values({
        userId,
        provider: "vercel",
        accountId: randomUUID(),
        accessToken: sql`${"plain-vercel-access"}`,
        refreshToken: null,
        scopes: [],
      })
      .returning({ id: integrationCredentials.id });

    assert.ok(nullableIntegration);

    // Check-only must report the plaintext without writing anything.
    const reported = await encryptPersistedOAuthCredentials({ checkOnly: true });
    assert.ok(reported.plaintextRemaining >= 6, "the report undercounted the seeded plaintext");
    assert.equal(rowsUpdated(reported, "account"), 0, "check-only must not write");
    assert.equal(rowsUpdated(reported, "integration_credentials"), 0, "check-only must not write");

    const stillPlain = await db()
      .select({ accessToken: account.accessToken })
      .from(account)
      .where(eq(account.id, seededAccount.id));

    assert.equal(stillPlain[0]?.accessToken, "plain-account-access");

    // The boot gate must refuse a half-converted table.
    await assert.rejects(assertPersistedCredentialsSealed, CredentialVaultError);

    const first = await encryptPersistedOAuthCredentials({ sealPlaintext: true });
    assert.ok(rowsUpdated(first, "account") >= 1);
    assert.ok(rowsUpdated(first, "integration_credentials") >= 2);
    assert.equal(first.plaintextRemaining, 0);

    const accountRow = (
      await db()
        .select({
          id: account.id,
          userId: account.userId,
          accessToken: account.accessToken,
          refreshToken: account.refreshToken,
          idToken: account.idToken,
        })
        .from(account)
        .where(eq(account.id, seededAccount.id))
    )[0];

    assert.ok(accountRow);
    assert.equal(openAccount("accessToken", accountRow), "plain-account-access");
    assert.equal(openAccount("refreshToken", accountRow), "plain-account-refresh");
    assert.equal(openAccount("idToken", accountRow), "plain-account-id");

    const integrationRow = await rawIntegrationTokens(seededIntegration.id);
    assert.equal(openIntegration("accessToken", integrationRow), "plain-integration-access");
    assert.equal(openIntegration("refreshToken", integrationRow), "plain-integration-refresh");
    // The owner module now reads it, which is the end-to-end proof.
    assert.equal(await getFreshAccessToken(seededIntegration.id), "plain-integration-access");

    const nullableRow = await rawIntegrationTokens(nullableIntegration.id);
    assert.equal(openIntegration("accessToken", nullableRow), "plain-vercel-access");
    assert.equal(nullableRow.refreshToken, null, "a NULL column must stay NULL");

    // Second run: nothing left to do, and the already-sealed rows are skipped
    // rather than double-sealed.
    const second = await encryptPersistedOAuthCredentials();
    assert.equal(rowsUpdated(second, "account"), 0);
    assert.equal(rowsUpdated(second, "integration_credentials"), 0);
    assert.equal(second.plaintextRemaining, 0);
    const afterSecond = await rawIntegrationTokens(seededIntegration.id);
    assert.equal(
      afterSecond.accessToken,
      integrationRow.accessToken,
      "an idempotent second run must not rewrite the envelope",
    );

    // And the boot gate now passes.
    await assertPersistedCredentialsSealed();
  });

  /**
   * The failure a shape-only check cannot see. A row sealed under a KEK this
   * process does not hold matches the envelope shape exactly — same prefix, same
   * algorithm, same field widths — so `isSealed` says yes, the plaintext count
   * says zero, and every read of that row throws at request time. Both the
   * conversion pass and the boot gate must ask whether the row OPENS.
   */
  test("an envelope from another key is reported, refused, and left alone", async (t) => {
    ensureCredentialTestEnv();

    const foreign = createCredentialVault({
      current: Buffer.from("fedcba9876543210fedcba9876543210", "utf8"),
    });

    const userId = await seedUser("test-vault-foreign-key");
    // The id is made first, so the envelope is bound to its own row: only the key is foreign.
    const rowId = createId("intc");

    const foreignEnvelope = foreign.seal(
      "token-from-a-rotated-key",
      credentialBinding(integrationCredentials.accessToken, { id: rowId, userId }),
    );

    const [seeded] = await db()
      .insert(integrationCredentials)
      .values({
        id: rowId,
        userId,
        provider: "vercel",
        accountId: randomUUID(),
        accessToken: foreignEnvelope,
        refreshToken: null,
        scopes: [],
      })
      .returning({ id: integrationCredentials.id });

    assert.ok(seeded);
    // The premise: the configured vault agrees this LOOKS sealed. Without this
    // the test could pass against a shape check that simply rejected the row.
    assert.ok(
      credentialVault().isSealed(foreignEnvelope),
      "the foreign envelope must be shape-valid, or this test proves nothing",
    );

    // Unconditional: an unopenable row left behind makes every later run of this
    // file fail on a state it did not create.
    t.after(async () => {
      await db().delete(integrationCredentials).where(eq(integrationCredentials.id, seeded.id));
    });

    const reported = await encryptPersistedOAuthCredentials({ checkOnly: true });
    assert.ok(reported.unopenableRemaining >= 1, "the check must count a field it cannot open");

    // The gate whose whole purpose is to stop a process that throws on every
    // credential read.
    await assert.rejects(assertPersistedCredentialsSealed, (err: unknown) => {
      assert.ok(err instanceof CredentialVaultError);
      assert.equal(err.failure, "unopenable_remaining");

      return true;
    });

    // Conversion must abort rather than skip it as already-done: it holds only
    // the new key, so it cannot rewrap, and pretending would half-apply a
    // rotation.
    await assert.rejects(
      () => encryptPersistedOAuthCredentials(),
      (err: unknown) => {
        assert.ok(err instanceof CredentialVaultError);
        assert.equal(err.failure, "unopenable_remaining");

        return true;
      },
    );

    const after = await rawIntegrationTokens(seeded.id);
    assert.equal(after.accessToken, foreignEnvelope, "the refused row must be untouched");
  });

  test("an unsupported envelope version is never double-sealed as plaintext", async (t) => {
    ensureCredentialTestEnv();
    const userId = await seedUser("test-vault-future-version");

    // The place does not matter: the version is replaced below, so no read gets that far.
    const current = credentialVault().seal(
      "token-from-a-future-version",
      credentialBinding(integrationCredentials.accessToken, { id: "intc_unused", userId }),
    );

    // oxlint-disable-next-line typescript/no-unsafe-call, typescript/no-unsafe-member-access -- this file sits in the tsconfig.test.json typecheck baseline: a SealedCredentialSecret has no `split`, so the type-aware rules read a compiler error type. Delete this line with the baseline entry.
    const unsupported = `acv0.${current.split(".").slice(1).join(".")}`;

    const [seeded] = await db()
      .insert(integrationCredentials)
      .values({
        userId,
        provider: "vercel",
        accountId: randomUUID(),
        // A raw SQL parameter: the brand refuses a string that is not a current envelope.
        accessToken: sql`${unsupported}`,
        refreshToken: null,
        scopes: [],
      })
      .returning({ id: integrationCredentials.id });

    assert.ok(seeded);

    t.after(async () => {
      await db().delete(integrationCredentials).where(eq(integrationCredentials.id, seeded.id));
    });

    const reported = await encryptPersistedOAuthCredentials({ checkOnly: true });
    assert.ok(reported.unopenableRemaining >= 1);
    await assert.rejects(
      () => encryptPersistedOAuthCredentials(),
      (error: unknown) =>
        error instanceof CredentialVaultError && error.failure === "unopenable_remaining",
    );

    const after = await rawIntegrationTokens(seeded.id);
    assert.equal(
      after.accessToken,
      unsupported,
      "the unsupported envelope must stay byte-identical",
    );
  });
});
