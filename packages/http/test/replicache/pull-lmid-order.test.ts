/**
 * A push that commits while a pull runs must not be acknowledged without its writes. Push does
 * not take the pull's advisory lock, so this test commits a push between the pull's entity reads.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { closeConnections, db } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { user } from "@alfred/db/schemas";
import { inArray } from "drizzle-orm";

import { handlePull } from "../../src/sync/pull";
import { handlePush } from "../../src/sync/push";
import { ENTITY_FETCHERS, SYNC_ENTITIES } from "../../src/sync/read";
import type { EntityFetcher } from "../../src/sync/read/entity-row";
import { dbBackedSkip } from "../support/db-backed";
import { applyServerEnvFixtures } from "../support/server-env";

// `serverEnv()` memoizes, so seed first. The plain form plants no service URL.
applyServerEnvFixtures();

const SKIP = dbBackedSkip("database+redis");

const ID_PREFIX = "test-rpull-lmid-";

const createdUserIds: string[] = [];

async function seedUser(): Promise<string> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Test User", email: `${userId}@example.test` });

  return userId;
}

describe("handlePull reads the LMIDs before the entity rows (DB-backed)", { skip: SKIP }, () => {
  after(async () => {
    if (createdUserIds.length) {
      // Todos and Replicache rows cascade from user.
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeRedis();
    await closeConnections();
  });

  test("a push that commits after the LMID read waits for the next pull, with its row", async (t) => {
    const userId = await seedUser();
    const clientGroupID = `${ID_PREFIX}g-${randomUUID()}`;
    const clientID = `${ID_PREFIX}c-${randomUUID()}`;
    const todoId = `${ID_PREFIX}t-${randomUUID()}`;
    const todoKey = `todo/${todoId}`;

    // The first pull binds the client group, so the push below does not wait on the pull's insert.
    const first = await handlePull(userId, { pullVersion: 1, clientGroupID, cookie: null });
    assert.ok("cookie" in first);

    const todoEntry = SYNC_ENTITIES.find((entry) => entry.slug === "todo");
    assert.ok(todoEntry, "todos are a synced entity");

    let pushed = false;

    const readTodosThenPush: EntityFetcher<"todo"> = async (tx, readerUserId, previous) => {
      const result = await ENTITY_FETCHERS.todo(tx, readerUserId, previous);

      if (!pushed) {
        pushed = true;
        // Another connection, so this push commits while the pull's transaction is still open.
        assert.deepEqual(
          await handlePush(userId, {
            pushVersion: 1,
            clientGroupID,
            mutations: [
              {
                id: 1,
                clientID,
                name: "todoCreate",
                args: { id: todoId, userId, name: "pushed", createdAt: new Date().toISOString() },
                timestamp: 1,
              },
            ],
          }),
          {},
        );
      }

      return result;
    };

    t.mock.method(todoEntry, "fetchRows", readTodosThenPush);

    const second = await handlePull(userId, {
      pullVersion: 1,
      clientGroupID,
      cookie: first.cookie,
    });

    assert.ok("cookie" in second);
    assert.ok(pushed, "the push ran inside the pull");

    // The LMIDs were read before the push committed, so this pull neither acknowledges nor puts.
    // The old order acknowledged the push here with no put, and the client dropped the todo.
    assert.equal(second.lastMutationIDChanges[clientID], undefined);
    assert.equal(
      second.patch.some((op) => op.op === "put" && op.key === todoKey),
      false,
    );

    t.mock.restoreAll();

    const third = await handlePull(userId, {
      pullVersion: 1,
      clientGroupID,
      cookie: second.cookie,
    });

    assert.ok("cookie" in third);
    assert.equal(third.lastMutationIDChanges[clientID], 1, "the next pull acknowledges the push");
    assert.ok(
      third.patch.some((op) => op.op === "put" && op.key === todoKey),
      "the next pull puts the pushed todo",
    );
  });
});
