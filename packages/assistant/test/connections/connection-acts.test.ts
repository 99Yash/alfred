import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { credentialActService } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { connectionActs, integrationCredentials, user } from "@alfred/db/schemas";
import { upsertCredential } from "@alfred/integrations/google";
import { eq, inArray } from "drizzle-orm";

import {
  openConnect,
  recordConnectionAct,
  settleConnect,
} from "../../src/connections/connection-acts";
import { createGoogleCredentialLifecycleHandler } from "../../src/runtime/adapters/google-credential-lifecycle";
import { dbBackedSkip } from "../support/db-backed";
import { applyServerEnvFixtures } from "../support/server-env";

/**
 * DB-backed: the record of the user's connects and disconnects (#2061). The routes that call the
 * writer are in `packages/http/test/connections/connection-acts.test.ts`.
 */
const SKIP = dbBackedSkip("database");

const createdUserIds: string[] = [];

async function seedUser(): Promise<string> {
  const userId = `test-cact-${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Test User", email: `${userId}@example.test` });

  return userId;
}

function actsOf(userId: string) {
  return db()
    .select()
    .from(connectionActs)
    .where(eq(connectionActs.userId, userId))
    .orderBy(connectionActs.startedAt);
}

/** The trigger's own message. Drizzle wraps it, so read the cause. */
function guardRefusal(err: unknown): boolean {
  return (
    err instanceof Error && err.cause instanceof Error && /issue #2061/.test(err.cause.message)
  );
}

describe("connection acts", { skip: SKIP }, () => {
  before(applyServerEnvFixtures);

  after(async () => {
    if (createdUserIds.length > 0) await db().delete(user).where(inArray(user.id, createdUserIds));
    await closeConnections();
  });

  test("a connect is open until its callback, and a callback that throws closes it as failed", async () => {
    const userId = await seedUser();
    const id = await openConnect({ userId, service: credentialActService("vercel") });

    const [open] = await actsOf(userId);
    assert.deepEqual([open?.kind, open?.service, open?.endedAt], ["connect", "vercel", null]);

    await assert.rejects(
      settleConnect({ id, userId }, () => Promise.reject(new Error("the exchange failed"))),
      /the exchange failed/,
    );

    const acts = await actsOf(userId);
    assert.deepEqual(
      acts.map((act) => act.outcome),
      ["failed"],
    );
  });

  test("a Google connect and disconnect are two acts, a token write is none, and both outlive the credential", async () => {
    const userId = await seedUser();
    const handler = createGoogleCredentialLifecycleHandler();

    const grant = {
      userId,
      accountId: "google-sub-1",
      accountLabel: "me@example.test",
      accessToken: "ya29.first",
      refreshToken: "1//refresh",
      expiresAt: new Date(Date.now() + 3_600_000),
      scopes: [],
      persona: null,
      metadata: {},
    };

    const credential = await upsertCredential(grant, db());
    // A new token for the same credential is not an act of the user.
    await upsertCredential({ ...grant, accessToken: "ya29.second" }, db());
    assert.equal((await actsOf(userId)).length, 0);

    await recordConnectionAct(
      {
        userId,
        kind: "connect",
        service: credentialActService("google"),
        account: { kind: "credential", accountId: grant.accountId },
        accountLabel: grant.accountLabel,
      },
      "own",
    );
    await handler.disconnect({ userId, credentialId: credential.id, disconnectedAt: new Date() });

    const left = await db()
      .select({ id: integrationCredentials.id })
      .from(integrationCredentials)
      .where(eq(integrationCredentials.userId, userId));

    assert.equal(left.length, 0);

    assert.deepEqual(
      (await actsOf(userId)).map((act) => [
        act.kind,
        act.service,
        act.accountId,
        act.accountLabel,
        act.outcome,
      ]),
      [
        ["connect", "google", "google-sub-1", "me@example.test", "done"],
        ["disconnect", "google", "google-sub-1", "me@example.test", "done"],
      ],
    );
  });

  test("the database refuses a second close, a change of the start, and a delete", async () => {
    const userId = await seedUser();
    const id = await openConnect({ userId, service: credentialActService("github") });
    const act = eq(connectionActs.id, id);

    await assert.rejects(
      db()
        .update(connectionActs)
        .set({ startedAt: new Date(0) })
        .where(act),
      guardRefusal,
    );

    await settleConnect({ id, userId }, async () => ({ end: { outcome: "refused" }, value: null }));

    await assert.rejects(
      db().update(connectionActs).set({ outcome: "done", endedAt: new Date() }).where(act),
      guardRefusal,
    );
    await assert.rejects(db().delete(connectionActs).where(act), guardRefusal);
    assert.equal((await actsOf(userId))[0]?.outcome, "refused");
  });
});
