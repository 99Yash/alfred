import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { ianaTimezoneSchema, type NotePage } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { documents, notes, user } from "@alfred/db/schemas";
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
  recallActiveByKey,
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
  const [note] = itemsOf(await listNotes(userId, TIMEZONE, { kind: "user", limit: 10 }));
  assert.ok(note);
  const detail = await getNote(userId, TIMEZONE, note.ref);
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
    assert.deepEqual(
      itemsOf(await findNotes(userId, TIMEZONE, { query: "Wrongco", limit: 10 })),
      [],
    );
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
    assert.deepEqual(itemsOf(await listNotes(userId, TIMEZONE, { limit: 10 })), []);
  });

  test("a confirmed web claim replaces the old value and cites the confirm", async () => {
    const userId = await seedUser();
    await create(userId, "employer", "Oldco");

    const proposal = await proposeFact({
      userId,
      key: "employer",
      value: "Newco",
      confidence: 0.9,
      author: "agent",
      evidence: [{ kind: "web_page", url: "https://newco.example.test" }],
      producer: claimProducer({ pipeline: "test" }),
    });

    assert.ok(proposal);
    await confirmFact({
      factId: proposal.id,
      userId,
      seenRowVersion: proposal.rowVersion,
      exec: "own",
    });

    const prompt = await readUserNoteGrounding(userId, TIMEZONE);
    assert.match(prompt, /Newco/);
    assert.doesNotMatch(prompt, /Oldco/);

    const now = (await userNote(userId)).statements.find((one) => one.status === "active");
    assert.deepEqual(
      now?.citations.map((citation) => [citation.kind, citation.action]),
      [["user_edit", "confirm"]],
    );
  });

  test("a rejected proposal stays in the Note one time, and out of the prompt", async () => {
    const userId = await seedUser();

    const [mail] = await db()
      .insert(documents)
      .values({
        userId,
        source: "gmail",
        sourceId: randomUUID(),
        content: "Hello from Pune",
        contentHash: randomUUID(),
      })
      .returning({ id: documents.id });

    assert.ok(mail);

    const proposal = await proposeFact({
      userId,
      key: "location",
      value: "Pune",
      confidence: 0.9,
      author: "agent",
      evidence: [{ kind: "document", id: mail.id }],
      producer: claimProducer({ pipeline: "test" }),
    });

    assert.ok(proposal);
    await rejectFact({ factId: proposal.id, userId, exec: "own" });
    // A later write makes a new plan, which must not add the rejection again.
    await create(userId, "employer", "Zedco");

    const { statements } = await userNote(userId);
    assert.deepEqual(
      statements.map((one) => [one.text, one.status]),
      [
        ["Location: Pune.", "rejected"],
        ["Employer: Zedco.", "active"],
      ],
    );
    assert.equal(statements[0]?.rejection?.action, "reject");
    assert.doesNotMatch(await readUserNoteGrounding(userId, TIMEZONE), /Pune/);
  });

  test("a stop word in a search matches a name only", async () => {
    const userId = await seedUser();
    await create(userId, "relationship:ana@acme.com", "manager");
    await create(userId, "relationship:will@beta.com", "colleague");

    const titlesOf = async (query: string) =>
      itemsOf(await findNotes(userId, TIMEZONE, { query, limit: 10 })).map((note) => note.title);

    assert.deepEqual(await titlesOf("invite to the launch"), []);
    assert.deepEqual(await titlesOf("Will"), ["will@beta.com"]);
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

    assert.deepEqual(itemsOf(await listNotes(userId, TIMEZONE, { limit: 10 })), []);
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

  test("a repeated edit with the id of an earlier one changes nothing", async () => {
    const userId = await seedUser();
    const first = await create(userId, "employer", "First");
    const newFactId = randomUUID();
    const edit = { factId: first.id, userId, newValue: "Second", newFactId, exec: "own" as const };
    assert.ok(await editFact(edit));
    await editFact({ factId: newFactId, userId, newValue: "Third", exec: "own" });

    assert.equal(await editFact(edit), null);

    const confirmed = await recallActiveByKey(userId, "employer");
    assert.deepEqual(
      confirmed.map((fact) => fact.value),
      ["Third"],
    );
    assert.match(await readUserNoteGrounding(userId, TIMEZONE), /Third/);
  });

  test("a rejection of a repeated value ends the statement of that claim", async () => {
    const userId = await seedUser();
    // One transaction gives each claim the same time, and the ids sort against the order of the acts.
    const [a, b, again] = [randomUUID(), randomUUID(), randomUUID()].toSorted().toReversed();
    assert.ok(a && b && again);

    await db().transaction(async (tx) => {
      const act = { userId, exec: tx };
      await createFact({ ...act, id: a, key: "employer", value: "Aco" });
      await editFact({ ...act, factId: a, newFactId: b, newValue: "Bco" });
      await editFact({ ...act, factId: b, newFactId: again, newValue: "Aco" });
      await rejectFact({ ...act, factId: again });
    });

    const { statements } = await userNote(userId);
    assert.deepEqual(
      statements.map((one) => [one.text, one.status]),
      [
        ["Employer: Aco.", "superseded"],
        ["Employer: Bco.", "superseded"],
        ["Employer: Aco.", "rejected"],
      ],
    );
    assert.equal(statements[2]?.rejection?.action, "reject");
  });

  test("the pages of a list and of a search give each Note one time", async () => {
    const userId = await seedUser();
    const other = await seedUser();

    for (const name of ["ana", "ben", "cho", "dev", "eli"]) {
      await create(userId, `relationship:${name}@acme.com`, "colleague");
    }

    // Equal times leave only the id to break the tie.
    await db().update(notes).set({ createdAt: new Date() }).where(eq(notes.userId, userId));

    const reads = [
      (reader: string, cursor?: string) => listNotes(reader, TIMEZONE, { limit: 2, cursor }),
      (reader: string, cursor?: string) =>
        findNotes(reader, TIMEZONE, { query: "colleague", limit: 2, cursor }),
    ];

    for (const read of reads) {
      const titles: string[] = [];
      const sizes: number[] = [];
      let cursor: string | undefined;

      do {
        const page = await read(userId, cursor);
        assert.equal(page.status, "listed");
        titles.push(...page.items.map((note) => note.title));
        sizes.push(page.items.length);

        if (page.next) assert.equal((await read(other, page.next)).status, "unknown_cursor");
        cursor = page.next ?? undefined;
      } while (cursor);

      assert.deepEqual(sizes, [2, 2, 1]);
      assert.equal(new Set(titles).size, 5);
    }
  });

  test("a Note of another user reads as no Note", async () => {
    const owner = await seedUser();
    const other = await seedUser();
    await create(owner, "relationship:priya@acme.com", "manager");

    const [note] = itemsOf(
      await findNotes(owner, TIMEZONE, { query: "priya@acme.com", limit: 10 }),
    );

    assert.ok(note);

    assert.equal(await getNote(other, TIMEZONE, note.ref), null);
    assert.deepEqual(
      itemsOf(await findNotes(other, TIMEZONE, { query: "priya@acme.com", limit: 10 })),
      [],
    );
  });
});
