import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { memoryPageEdit, newStatementId } from "@alfred/contracts";
import { registrableDomain, thingKey } from "@alfred/contracts/thing-key";
import { closeConnections, db } from "@alfred/db";
import { notes, user } from "@alfred/db/schemas";
import { eq } from "drizzle-orm";

import { fetchNotes } from "../../src/sync/read/notes";
import { dbBackedSkip } from "../support/db-backed";

const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-rnote-";

const userId = `${ID_PREFIX}${randomUUID()}`;

describe("fetchNotes (DB-backed)", { skip: SKIP }, () => {
  after(async () => {
    await db().delete(user).where(eq(user.id, userId));
    await closeConnections();
  });

  test("a Note that does not parse costs one row, never the pull", async () => {
    await db()
      .insert(user)
      .values({ id: userId, name: "Test User", email: `${userId}@example.test` });

    const noteOf = (text: string) => ({
      userId,
      noteId: `note_${randomUUID()}`,
      version: 1,
      producer: { pipeline: "test", runId: null, commit: null, model: null },
      statements: [
        {
          id: newStatementId(),
          text,
          mark: "user_said" as const,
          state: { status: "active" as const },
          citations: [memoryPageEdit("create", new Date().toISOString())],
          trueFrom: null,
          trueUntil: null,
        },
      ],
    });

    const bad = noteOf("Allergy: peanut.");
    const good = noteOf("Relationship to the user: manager.");
    const pin = bad.statements[0]?.id;
    const domain = registrableDomain("acme.com");
    assert.ok(pin);
    assert.ok(domain);
    const person = thingKey({ domain, key: "ana@acme.com" });
    assert.ok(person);

    // The table accepts a repeated pin, and the parser refuses it.
    await db()
      .insert(notes)
      .values([
        { ...bad, subject: "user", title: "The user", pinnedStatementIds: [pin, pin] },
        {
          ...good,
          subject: "thing",
          title: "ana@acme.com",
          thingKind: "person",
          thingKeys: [person],
        },
      ]);

    const pulled = async () =>
      (await db().transaction((tx) => fetchNotes(tx, userId, {}))).rows.map(({ id }) => id);

    assert.deepEqual(await pulled(), [good.noteId]);

    // The Note comes back when its row is good again.
    await db()
      .update(notes)
      .set({ pinnedStatementIds: [pin] })
      .where(eq(notes.noteId, bad.noteId));
    assert.deepEqual(new Set(await pulled()), new Set([good.noteId, bad.noteId]));
  });
});
