import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { proposeFact, readPageNotes } from "@alfred/assistant/knowledge";
import { closeConnections, db } from "@alfred/db";
import { user, userFacts } from "@alfred/db/schemas";
import { and, eq, inArray } from "drizzle-orm";

import { fetchFacts } from "../../src/sync/read/facts";
import { serverMutators } from "../../src/sync/write";
import { dbBackedSkip } from "../support/db-backed";

/** The producer of a seeded claim (ADR-0123). */
const TEST_PRODUCER = { pipeline: "test", runId: null, commit: null, model: null };

const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-rfact-";

const createdUserIds: string[] = [];

async function seedUser(): Promise<string> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Test User", email: `${userId}@example.test` });

  return userId;
}

async function rowsForKey(userId: string, key: string) {
  return db()
    .select({
      id: userFacts.id,
      key: userFacts.key,
      value: userFacts.value,
      status: userFacts.status,
      supersedesId: userFacts.supersedesId,
    })
    .from(userFacts)
    .where(and(eq(userFacts.userId, userId), eq(userFacts.key, key)));
}

describe("serverMutators fact invariants (DB-backed, #330)", { skip: SKIP }, () => {
  after(async () => {
    if (createdUserIds.length) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeConnections();
  });

  test("factConfirm supersedes the prior confirmed single-valued truth", async () => {
    const userId = await seedUser();
    const oldId = `${ID_PREFIX}old-${randomUUID()}`;
    const proposedId = `${ID_PREFIX}new-${randomUUID()}`;
    await db()
      .insert(userFacts)
      .values([
        {
          id: oldId,
          userId,
          key: "employer",
          value: "Oliv AI",
          confidence: 1,
          status: "confirmed",
          author: "user",
          evidence: [{ kind: "chat_message", id: "msg_test" }],
          producer: TEST_PRODUCER,
        },
        {
          id: proposedId,
          userId,
          key: "employer",
          value: "NewCo",
          confidence: 0.95,
          status: "proposed",
          author: "agent",
          evidence: [{ kind: "document", id: "doc_1" }],
          producer: TEST_PRODUCER,
        },
      ]);

    await db().transaction((tx) =>
      serverMutators.factConfirm.run(tx, { factId: proposedId, seenRowVersion: 0 }, userId),
    );

    const rows = await rowsForKey(userId, "employer");
    const old = rows.find((row) => row.id === oldId);
    const confirmed = rows.find((row) => row.id === proposedId);
    assert.equal(old?.status, "superseded");
    assert.equal(confirmed?.status, "confirmed");
    assert.equal(confirmed.supersedesId, oldId);
  });

  test("factReject ends only the proposal that the user saw", async () => {
    const userId = await seedUser();

    const propose = async (value: string) => {
      const fact = await proposeFact({
        userId,
        key: "employer",
        value,
        confidence: 0.9,
        author: "agent",
        evidence: [{ kind: "observation", id: "obs_test" }],
        producer: TEST_PRODUCER,
      });

      assert.ok(fact);

      return fact;
    };

    const act = (
      name: "factConfirm" | "factReject",
      args: { factId: string; seenRowVersion: number },
    ) => db().transaction((tx) => serverMutators[name].run(tx, args, userId));

    const statusOf = async (factId: string) =>
      (await rowsForKey(userId, "employer")).find((row) => row.id === factId)?.status;

    const { id: factId } = await propose("Oliv AI");
    await act("factReject", { factId, seenRowVersion: 7 });
    assert.equal(await statusOf(factId), "proposed");

    // Two tabs: one confirms, and the reject of the other one comes later. An old tab sends no version.
    await act("factConfirm", { factId, seenRowVersion: 0 });
    await act("factReject", { factId, seenRowVersion: 0 });
    await db().transaction((tx) => serverMutators.factReject.run(tx, { factId }, userId));
    assert.equal(await statusOf(factId), "confirmed");
    const [note] = await db().transaction((tx) => readPageNotes(tx, userId));
    assert.deepEqual(
      note?.statements.map(({ text }) => text),
      ["Employer: Oliv AI."],
    );

    const other = await propose("NewCo");
    await act("factReject", { factId: other.id, seenRowVersion: 0 });
    assert.equal(await statusOf(other.id), "rejected");
  });

  test("a pull gives the reason that Settings cannot take a proposal, and again when it changes", async () => {
    const userId = await seedUser();

    const propose = async (key: string, value: string) => {
      const fact = await proposeFact({
        userId,
        key,
        value,
        confidence: 0.9,
        author: "agent",
        evidence: [{ kind: "observation", id: "obs_test" }],
        producer: TEST_PRODUCER,
      });

      assert.ok(fact);

      return fact;
    };

    /** The changed entries of a pull, after the client has `seen`. */
    const pull = async (seen: Record<string, { v: number }> = {}) =>
      (await db().transaction((tx) => fetchFacts(tx, userId, seen))).rows.map((row) => ({
        id: row.id,
        v: row.rowVersion,
        claimVersion: row.serialized.claimVersion,
        problem: row.serialized.settingProblem,
      }));

    const country = await propose("home_country", "India");
    const [first] = await pull();
    assert.ok(first);
    assert.deepEqual([first.problem, first.claimVersion], ["no_city", country.rowVersion]);

    const seen = { [country.id]: { v: first.v } };
    assert.deepEqual(await pull(seen), []);

    const city = await propose("home_city", "Pune");
    await db().transaction((tx) =>
      serverMutators.factConfirm.run(tx, { factId: city.id, seenRowVersion: 0 }, userId),
    );

    // The stored claim did not change, and the entry does.
    assert.deepEqual(await pull(seen), [{ id: country.id, v: 0, claimVersion: 0, problem: null }]);
  });
});
