import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { ianaTimezoneSchema, type NotePage } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { notes, user } from "@alfred/db/schemas";
import { eq, inArray } from "drizzle-orm";

import {
  claimProducer,
  confirmFact,
  createFact,
  editFact,
  findNotes,
  getNote,
  listNotes,
  proposeFact,
  readUserNoteGrounding,
  rejectFact,
} from "@alfred/assistant/knowledge";
import { dbBackedSkip } from "../support/db-backed";

/**
 * A write of the memory page keeps the Notes current (owner decision, 2026-12-29; memory.md
 * section 5). The worst error is a prompt that states a value that the user corrected. Needs a
 * migrated `DATABASE_URL`.
 */
const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-claim-notes-";

const TIMEZONE = ianaTimezoneSchema.parse("Asia/Kolkata");

const createdUserIds: string[] = [];

async function seedUser(): Promise<string> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Test User", email: `${userId}@example.test` });

  return userId;
}

async function create(userId: string, key: string, value: unknown) {
  const fact = await createFact({ id: randomUUID(), userId, key, value, exec: "own" });
  assert.ok(fact);

  return fact;
}

function itemsOf(page: NotePage) {
  assert.ok(page.status === "listed");

  return page.items;
}

async function userNote(userId: string) {
  const [note] = itemsOf(await listNotes(userId, { kind: "user", limit: 10 }));
  assert.ok(note);
  const detail = await getNote(userId, note.ref);
  assert.ok(detail);

  return detail;
}

describe("the memory page keeps the Notes current (DB-backed)", { skip: SKIP }, () => {
  after(async () => {
    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeConnections();
    await closeRedis();
  });

  test("an edit supersedes the old statement, and the prompt holds only the new value", async () => {
    const userId = await seedUser();
    const old = await create(userId, "employer", "Oldco");
    assert.match(await readUserNoteGrounding(userId, TIMEZONE), /Oldco/);

    await editFact({ factId: old.id, userId, newValue: "Newco", exec: "own" });

    const { statements } = await userNote(userId);
    const [before, now] = statements;
    assert.deepEqual(
      statements.map((one) => one.status),
      ["superseded", "active"],
    );
    assert.equal(before?.supersededBy, now?.id);

    const prompt = await readUserNoteGrounding(userId, TIMEZONE);
    assert.match(prompt, /Newco/);
    assert.doesNotMatch(prompt, /Oldco/);
  });

  test("a rejection leaves the prompt and stays in the Note", async () => {
    const userId = await seedUser();
    const fact = await create(userId, "employer", "Wrongco");

    await rejectFact({ factId: fact.id, userId, exec: "own" });

    assert.equal(await readUserNoteGrounding(userId, TIMEZONE), "");
    assert.deepEqual(
      (await userNote(userId)).statements.map((one) => one.status),
      ["rejected"],
    );
    assert.deepEqual(itemsOf(await findNotes(userId, { query: "Wrongco", limit: 10 })), []);
  });

  test("a claim that cannot move never fails the confirm of the user", async () => {
    const userId = await seedUser();

    const proposal = await proposeFact({
      userId,
      key: "location",
      value: "Pune",
      confidence: 0.9,
      author: "agent",
      evidence: [{ kind: "observation", id: "obs_that_does_not_exist" }],
      producer: claimProducer({ pipeline: "test" }),
    });

    assert.ok(proposal);

    const confirmed = await confirmFact({
      factId: proposal.id,
      userId,
      seenRowVersion: proposal.rowVersion,
      exec: "own",
    });

    assert.equal(confirmed?.status, "confirmed");
    assert.deepEqual(itemsOf(await listNotes(userId, { limit: 10 })), []);
  });

  test("a rollback of the page write takes its Note with it", async () => {
    const userId = await seedUser();
    const undo = new Error("undo");

    await assert.rejects(
      db().transaction(async (tx) => {
        await createFact({ id: randomUUID(), userId, key: "employer", value: "Ghostco", exec: tx });
        throw undo;
      }),
      undo,
    );

    assert.deepEqual(itemsOf(await listNotes(userId, { limit: 10 })), []);
  });

  test("writes at one time give one current version with every statement", async () => {
    const userId = await seedUser();
    const values = ["one", "two", "three", "four", "five", "six"];

    await Promise.all(values.map((value) => create(userId, `custom_${value}`, value)));

    const rows = await db().select().from(notes).where(eq(notes.userId, userId));
    const current = rows.filter((row) => row.supersededAt === null);
    assert.equal(current.length, 1);
    assert.equal(current[0]?.version, values.length);
    assert.equal(current[0].statements.length, values.length);
  });

  test("a Note of another user reads as no Note", async () => {
    const owner = await seedUser();
    const other = await seedUser();
    await create(owner, "relationship:priya@acme.com", "manager");
    const [note] = itemsOf(await findNotes(owner, { query: "priya@acme.com", limit: 10 }));
    assert.ok(note);

    assert.equal(await getNote(other, note.ref), null);
    assert.deepEqual(itemsOf(await findNotes(other, { query: "priya@acme.com", limit: 10 })), []);
  });
});
