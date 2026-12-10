import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { beforeEach, describe, test } from "node:test";

import { encryptedAuthAdapter, type AuthAdapter } from "../src/credential-adapter";
import {
  type ACCOUNT_SECRET_FIELDS,
  createCredentialVault,
  credentialBinding,
  CredentialVaultError,
} from "@alfred/db/credential-vault";
import { account } from "@alfred/db/schemas";
import { isRecord } from "@alfred/contracts";
import { asTestDouble } from "./support/test-double";

/**
 * The inner adapter (Postgres) sees only envelopes; Better Auth sees only plaintext.
 * Each case asserts both halves, or a decorator that seals but never opens would pass.
 */

const vault = createCredentialVault({ current: randomBytes(32) });

/** The row the fake store holds. Each envelope is bound to its row id and owner. */
const PLACE = { id: "acc_1", userId: "usr_1" };

type AccountSecretField = (typeof ACCOUNT_SECRET_FIELDS)[number];

function sealAt(field: AccountSecretField, plaintext: string) {
  return vault.seal(plaintext, credentialBinding(account[field], PLACE));
}

function openAt(field: AccountSecretField, persisted: unknown, place = PLACE) {
  return vault.open(persisted, credentialBinding(account[field], place));
}

const ACCESS = "ya29.access-token";

const REFRESH = "1//refresh-token";

const ID_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

type Call = { op: string; model: string; payload: unknown };

/** Stands in for drizzle. `store.row` is what Postgres holds. */
function recordingAdapter() {
  const calls: Call[] = [];

  interface RowStore {
    row: Record<string, unknown>;
  }

  const store: RowStore = { row: {} };

  const fake = {
    id: "recording",
    create: async (data: { model: string; data: Record<string, unknown> }) => {
      calls.push({ op: "create", model: data.model, payload: data.data });
      store.row = { id: "acc_1", ...data.data };

      return store.row;
    },
    findOne: async (data: { model: string }) => {
      calls.push({ op: "findOne", model: data.model, payload: null });

      return store.row;
    },
    findMany: async (data: { model: string }) => {
      calls.push({ op: "findMany", model: data.model, payload: null });

      return [store.row];
    },
    update: async (data: { model: string; update: Record<string, unknown> }) => {
      calls.push({ op: "update", model: data.model, payload: data.update });
      store.row = { ...store.row, ...data.update };

      return store.row;
    },
    updateMany: async (data: { model: string; update: Record<string, unknown> }) => {
      calls.push({ op: "updateMany", model: data.model, payload: data.update });
      store.row = { ...store.row, ...data.update };

      return 1;
    },
    count: async (data: { model: string }) => {
      calls.push({ op: "count", model: data.model, payload: null });

      return 1;
    },
    delete: async (data: { model: string }) => {
      calls.push({ op: "delete", model: data.model, payload: null });
    },
    deleteMany: async (data: { model: string }) => {
      calls.push({ op: "deleteMany", model: data.model, payload: null });

      return 1;
    },
    // They take a `where` and return a row, like `findOne` and `update`.
    consumeOne: async (data: { model: string }) => {
      calls.push({ op: "consumeOne", model: data.model, payload: null });

      return store.row;
    },
    incrementOne: async (data: {
      model: string;
      increment: Record<string, number>;
      set?: Record<string, unknown> | undefined;
    }) => {
      calls.push({ op: "incrementOne", model: data.model, payload: data.set ?? null });
      store.row = { ...store.row, ...data.set };

      return store.row;
    },
    transaction: async <R>(callback: (trx: AuthAdapter) => Promise<R>): Promise<R> => {
      calls.push({ op: "transaction", model: "-", payload: null });

      // A separate undecorated handle, as drizzle gives. Catches a decorator that does not recurse.
      return callback(asTestDouble<AuthAdapter>(fake));
    },
  };

  return {
    calls,
    setStored: (row: Record<string, unknown>) => {
      store.row = row;
    },
    getStored: () => store.row,
    adapter: asTestDouble<AuthAdapter>(fake),
  };
}

function build() {
  const inner = recordingAdapter();
  const factory = encryptedAuthAdapter(() => inner.adapter, vault);
  // `betterAuth` passes its resolved options; the decorator does not read them.
  const outer = factory({});

  return { inner, outer };
}

function payloadOf(
  inner: ReturnType<typeof recordingAdapter>,
  op: string,
): Record<string, unknown> {
  const call = inner.calls.find((c) => c.op === op);
  assert.ok(call, `expected the inner adapter to receive a ${op}`);
  assert.ok(isRecord(call.payload));

  return call.payload;
}

let harness: ReturnType<typeof build>;

beforeEach(() => {
  harness = build();
});

describe("encryptedAuthAdapter: account writes are sealed", () => {
  test("create seals all three token fields and returns plaintext", async () => {
    const created = await harness.outer.create<Record<string, unknown>, Record<string, unknown>>({
      model: "account",
      data: {
        userId: "usr_1",
        accountId: "goog_1",
        accessToken: ACCESS,
        refreshToken: REFRESH,
        idToken: ID_TOKEN,
      },
    });

    const written = payloadOf(harness.inner, "create");

    assert.equal(typeof written.id, "string", "the adapter must make the row id before the seal");
    const place = { id: String(written.id), userId: "usr_1" };

    for (const [field, plaintext] of [
      ["accessToken", ACCESS],
      ["refreshToken", REFRESH],
      ["idToken", ID_TOKEN],
    ] as const) {
      assert.ok(vault.isSealed(written[field]), `${field} reached the database unsealed`);
      assert.equal(openAt(field, written[field], place), plaintext);
      assert.notEqual(written[field], plaintext);
      assert.equal(created[field], plaintext, `${field} was not opened for the caller`);
    }

    assert.equal(written.accountId, "goog_1");
  });

  test("update seals the fields it carries, and updateMany refuses a token", async () => {
    harness.inner.setStored({ ...PLACE });

    await harness.outer.update({
      model: "account",
      where: [{ field: "id", value: "acc_1" }],
      update: { accessToken: "ya29.rotated" },
    });
    const updated = payloadOf(harness.inner, "update");
    assert.ok(vault.isSealed(updated.accessToken));
    assert.equal(openAt("accessToken", updated.accessToken), "ya29.rotated");

    // One envelope is bound to one row, so a bulk token write is refused.
    await assert.rejects(
      () =>
        harness.outer.updateMany({
          model: "account",
          where: [{ field: "userId", value: "usr_1" }],
          update: { refreshToken: "1//rotated", scope: "email" },
        }),
      CredentialVaultError,
    );
    assert.ok(!harness.inner.calls.some((c) => c.op === "updateMany"));
  });

  test("update returns the opened row", async () => {
    harness.inner.setStored({
      id: "acc_1",
      userId: "usr_1",
      accessToken: sealAt("accessToken", ACCESS),
    });

    const result = await harness.outer.update<Record<string, unknown>>({
      model: "account",
      where: [{ field: "id", value: "acc_1" }],
      update: { scope: "email" },
    });

    assert.equal(result?.accessToken, ACCESS);
  });

  test("omitted and null token fields stay omitted and null", async () => {
    const created = await harness.outer.create<Record<string, unknown>, Record<string, unknown>>({
      model: "account",
      data: { userId: "usr_1", accountId: "goog_1", accessToken: ACCESS, refreshToken: null },
    });

    const written = payloadOf(harness.inner, "create");
    assert.equal(written.refreshToken, null, "null must not be sealed into a string");
    assert.ok(!("idToken" in written), "an absent field must not be invented");
    assert.equal(created.refreshToken, null);
  });
});

describe("encryptedAuthAdapter: account reads are opened", () => {
  beforeEach(() => {
    harness.inner.setStored({
      id: "acc_1",
      userId: "usr_1",
      accountId: "goog_1",
      accessToken: sealAt("accessToken", ACCESS),
      refreshToken: sealAt("refreshToken", REFRESH),
      idToken: sealAt("idToken", ID_TOKEN),
      scope: "email profile",
    });
  });

  test("findOne opens every token field", async () => {
    const row = await harness.outer.findOne<Record<string, unknown>>({
      model: "account",
      where: [{ field: "id", value: "acc_1" }],
    });

    assert.equal(row?.accessToken, ACCESS);
    assert.equal(row.refreshToken, REFRESH);
    assert.equal(row.idToken, ID_TOKEN);
    assert.equal(row.scope, "email profile");
  });

  test("findMany opens every row", async () => {
    const rows = await harness.outer.findMany<Record<string, unknown>>({ model: "account" });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.accessToken, ACCESS);
  });

  test("a projection that omits the tokens still works", async () => {
    harness.inner.setStored({ id: "acc_1", scope: "email" });

    const row = await harness.outer.findOne<Record<string, unknown>>({
      model: "account",
      where: [{ field: "id", value: "acc_1" }],
      select: ["id", "scope"],
    });

    assert.equal(row?.scope, "email");
    assert.ok(!("accessToken" in row));
  });

  test("a plaintext row fails closed instead of passing through", async () => {
    // A row the backfill missed. Serving it would hide plaintext tokens at rest.
    harness.inner.setStored({ id: "acc_1", accessToken: "ya29.never-encrypted" });
    await assert.rejects(
      () => harness.outer.findOne({ model: "account", where: [{ field: "id", value: "acc_1" }] }),
      CredentialVaultError,
    );
  });
});

describe("encryptedAuthAdapter: scope of the boundary", () => {
  test("other models pass through untouched in both directions", async () => {
    // `session.token` is a lookup id; sealing it would break every lookup.
    const created = await harness.outer.create<Record<string, unknown>, Record<string, unknown>>({
      model: "session",
      data: { token: "sess_plain", accessToken: "not-an-account-field" },
    });

    const written = payloadOf(harness.inner, "create");
    assert.equal(written.token, "sess_plain");
    assert.equal(
      written.accessToken,
      "not-an-account-field",
      "a same-named field on another model must not be sealed",
    );
    assert.equal(created.accessToken, "not-an-account-field");
  });

  test("count, delete, and deleteMany delegate unchanged", async () => {
    assert.equal(await harness.outer.count({ model: "account" }), 1);
    await harness.outer.delete({ model: "account", where: [{ field: "id", value: "acc_1" }] });
    assert.equal(
      await harness.outer.deleteMany({ model: "account", where: [{ field: "id", value: "x" }] }),
      1,
    );
    assert.deepEqual(
      harness.inner.calls.map((c) => c.op),
      ["count", "delete", "deleteMany"],
    );
  });

  /** Nothing routes these at `account` today; the cases pin the boundary, not a live path. */
  test("consumeOne opens the row it deletes", async () => {
    harness.inner.setStored({
      id: "acc_1",
      userId: "usr_1",
      accessToken: sealAt("accessToken", ACCESS),
    });

    const consumed = await harness.outer.consumeOne<{ accessToken: string }>({
      model: "account",
      where: [{ field: "id", value: "acc_1" }],
    });

    assert.equal(
      consumed?.accessToken,
      ACCESS,
      "an undecorated consumeOne hands Better Auth an envelope and it uses it as a token",
    );
  });

  test("incrementOne seals its `set` map and opens the result", async () => {
    harness.inner.setStored({ ...PLACE });

    const bumped = await harness.outer.incrementOne<{ accessToken: string }>({
      model: "account",
      where: [{ field: "id", value: "acc_1" }],
      increment: { failedAttempts: 1 },
      // `set` writes absolute values, so it is a token write path.
      set: { accessToken: "ya29.replaced" },
    });

    const written = payloadOf(harness.inner, "incrementOne");
    assert.ok(vault.isSealed(written.accessToken), "`set` reached the database unsealed");
    assert.equal(bumped?.accessToken, "ya29.replaced", "the result was not opened for the caller");
  });

  test("an increment on a sealed column is refused", async () => {
    // A sealed field holds a string envelope, so incrementing it makes no sense.
    await assert.rejects(
      () =>
        harness.outer.incrementOne({
          model: "account",
          where: [{ field: "id", value: "acc_1" }],
          increment: { accessToken: 1 },
        }),
      CredentialVaultError,
    );
    assert.equal(harness.inner.calls.length, 0);
  });

  test("consumeOne and incrementOne leave other models alone", async () => {
    harness.inner.setStored({ id: "ver_1", value: "plain-verification-token" });

    const consumed = await harness.outer.consumeOne<{ value: string }>({
      model: "verification",
      where: [{ field: "identifier", value: "x" }],
    });

    assert.equal(consumed?.value, "plain-verification-token");

    const limited = await harness.outer.incrementOne<{ value: string }>({
      model: "rateLimit",
      where: [{ field: "key", value: "k" }],
      increment: { count: 1 },
    });

    assert.equal(limited?.value, "plain-verification-token");
  });

  test("a where clause on a sealed column is rejected, not silently unmatched", async () => {
    // Fresh nonces mean a plaintext token `where` can never match.
    await assert.rejects(
      () =>
        harness.outer.findOne({
          model: "account",
          where: [{ field: "accessToken", value: ACCESS }],
        }),
      CredentialVaultError,
    );
    assert.equal(
      harness.inner.calls.length,
      0,
      "the rejected query must not reach the database at all",
    );
  });

  test("every member that takes a where rejects a sealed column", async () => {
    // The guard is on the `where`, so it covers members that return no token too.
    const sealedWhere = [{ field: "refreshToken", value: REFRESH }];
    await assert.rejects(
      () => harness.outer.count({ model: "account", where: sealedWhere }),
      CredentialVaultError,
    );
    await assert.rejects(
      () => harness.outer.delete({ model: "account", where: sealedWhere }),
      CredentialVaultError,
    );
    await assert.rejects(
      () => harness.outer.deleteMany({ model: "account", where: sealedWhere }),
      CredentialVaultError,
    );
    await assert.rejects(
      () => harness.outer.findMany({ model: "account", where: sealedWhere }),
      CredentialVaultError,
    );
    await assert.rejects(
      () => harness.outer.updateMany({ model: "account", where: sealedWhere, update: {} }),
      CredentialVaultError,
    );
    await assert.rejects(
      () => harness.outer.consumeOne({ model: "account", where: sealedWhere }),
      CredentialVaultError,
    );
    await assert.rejects(
      () =>
        harness.outer.incrementOne({
          model: "account",
          where: sealedWhere,
          increment: { failedAttempts: 1 },
        }),
      CredentialVaultError,
    );
    assert.equal(harness.inner.calls.length, 0);
  });
});

describe("encryptedAuthAdapter: transactions", () => {
  test("the transaction handle is decorated too", async () => {
    // Better Auth links a social account inside a transaction, so fresh tokens arrive here.
    const linked = await harness.outer.transaction(async (trx) =>
      trx.create<Record<string, unknown>, Record<string, unknown>>({
        model: "account",
        data: { userId: "usr_1", accountId: "goog_1", accessToken: ACCESS },
      }),
    );

    const written = payloadOf(harness.inner, "create");
    assert.ok(vault.isSealed(written.accessToken), "the transactional write bypassed the vault");
    assert.equal(linked.accessToken, ACCESS);
    assert.ok(harness.inner.calls.some((c) => c.op === "transaction"));
  });

  test("reads inside a transaction are opened", async () => {
    harness.inner.setStored({
      id: "acc_1",
      userId: "usr_1",
      accessToken: sealAt("accessToken", ACCESS),
    });

    const row = await harness.outer.transaction(async (trx) =>
      trx.findOne<Record<string, unknown>>({
        model: "account",
        where: [{ field: "id", value: "acc_1" }],
      }),
    );

    assert.equal(row?.accessToken, ACCESS);
  });
});

describe("encryptedAuthAdapter: declared joins", () => {
  test("an account joined onto another model is opened", async () => {
    harness.inner.setStored({
      id: "ses_1",
      token: "sess_plain",
      account: [{ id: "acc_1", userId: "usr_1", accessToken: sealAt("accessToken", ACCESS) }],
    });

    const row = await harness.outer.findOne<{
      token: string;
      account: Array<{ accessToken: string }>;
    }>({
      model: "session",
      where: [{ field: "id", value: "ses_1" }],
      join: { account: true },
    });

    assert.equal(row?.token, "sess_plain");
    assert.equal(row.account[0]?.accessToken, ACCESS);
  });

  test("an outer model may filter on a same-named field while joining account", async () => {
    harness.inner.setStored({
      id: "ses_1",
      accessToken: "session-index-value",
      account: [{ id: "acc_1", userId: "usr_1", accessToken: sealAt("accessToken", ACCESS) }],
    });

    const row = await harness.outer.findOne<{
      account: Array<{ accessToken: string }>;
    }>({
      model: "session",
      where: [{ field: "accessToken", value: "session-index-value" }],
      join: { account: true },
    });

    assert.equal(row?.account[0]?.accessToken, ACCESS);
  });

  test("a one-to-one join yields an object, and is opened", async () => {
    harness.inner.setStored({
      id: "ses_1",
      account: { id: "acc_1", userId: "usr_1", accessToken: sealAt("accessToken", ACCESS) },
    });

    const row = await harness.outer.findOne<{ account: { accessToken: string } }>({
      model: "session",
      where: [{ field: "id", value: "ses_1" }],
      join: { account: true },
    });

    assert.equal(row?.account.accessToken, ACCESS);
  });

  test("a join to some other model is left alone", async () => {
    // Driven by the declared join key, not by any key named `accessToken`.
    harness.inner.setStored({
      id: "ses_1",
      user: { id: "usr_1", accessToken: "some-unrelated-value" },
    });

    const row = await harness.outer.findOne<{ user: { accessToken: string } }>({
      model: "session",
      where: [{ field: "id", value: "ses_1" }],
      join: { user: true },
    });

    assert.equal(row?.user.accessToken, "some-unrelated-value");
  });
});
