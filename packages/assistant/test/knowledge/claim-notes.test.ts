import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { ianaTimezoneSchema, type NotePage } from "@alfred/contracts";
import { FORGOTTEN_REASON } from "@alfred/contracts/notes";
import { closeConnections, db, type DbTransaction } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { notes, user } from "@alfred/db/schemas";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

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
  const read = await getNote(userId, TIMEZONE, { ref: note.ref });
  assert.ok(read.status === "found");

  return read.note;
}

/** The current user Note as the table holds it. A reader leaves out a forgotten statement. */
async function storedUserNote(userId: string) {
  const [note] = await db()
    .select()
    .from(notes)
    .where(and(eq(notes.userId, userId), eq(notes.subject, "user"), isNull(notes.supersededAt)));

  assert.ok(note);

  return note;
}

/** Wait until Postgres shows that a different session waits for a lock that `tx` holds. */
async function untilOneWaitsFor(tx: DbTransaction): Promise<void> {
  const deadline = Date.now() + 10_000;

  while (Date.now() < deadline) {
    const { rowCount } = await tx.execute(
      sql`select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`,
    );

    if (rowCount) return;
  }

  assert.fail("no session waited for the lock");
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
    const [now, before] = statements;
    assert.deepEqual(
      statements.map((one) => one.status),
      ["active", "superseded"],
    );
    assert.equal(before?.supersededBy, now?.id);

    const prompt = await readUserNoteGrounding(userId, TIMEZONE);
    assert.match(prompt, /Newco/);
    assert.doesNotMatch(prompt, /Oldco/);
  });

  test("a rejection leaves the prompt and stays in the Note", async () => {
    const userId = await seedUser();
    const fact = await create(userId, "employer", "Wrongco");

    const rejected = await rejectFact({ factId: fact.id, userId, exec: "own" });
    // A later write makes a new plan, which must not change the forgotten statement again.
    await create(userId, "relationship:ana@acme.com", "manager");

    const note = await storedUserNote(userId);
    assert.equal(note.version, 2);
    assert.deepEqual(
      note.statements.map((one) => [one.text, one.state]),
      [
        [
          "Employer: Wrongco.",
          {
            status: "retired",
            reason: FORGOTTEN_REASON,
            at: rejected?.validUntil?.toISOString(),
          },
        ],
      ],
    );

    assert.equal(await readUserNoteGrounding(userId, TIMEZONE), "");
    assert.deepEqual(await getNote(userId, TIMEZONE, { ref: note.noteId }), {
      status: "not_found",
    });
    assert.deepEqual(itemsOf(await listNotes(userId, TIMEZONE, { kind: "user", limit: 10 })), []);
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

  test("a proposal that moves during its confirm keeps the older value", async () => {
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
    const { id: factId, rowVersion: seenRowVersion } = proposal;

    const confirming = await db().transaction(async (tx) => {
      await rejectFact({ factId, userId, exec: tx });

      const outcome = confirmFact({ factId, userId, seenRowVersion, exec: "own" }).then(
        () => "committed",
        (e: unknown) => String(e),
      );

      await untilOneWaitsFor(tx);

      // In an object, so the transaction does not wait for the confirm that waits for it.
      return { outcome };
    });

    assert.match(await confirming.outcome, /confirmFact returned no row/);

    const confirmed = await recallActiveByKey(userId, "employer");
    assert.deepEqual(
      confirmed.map((fact) => fact.value),
      ["Oldco"],
    );
    assert.match(await readUserNoteGrounding(userId, TIMEZONE), /Oldco/);
  });

  test("a stop word in a search matches a name only", async () => {
    const userId = await seedUser();
    await create(userId, "relationship:ana@acme.com", "manager");
    await create(userId, "relationship:will@beta.com", "colleague");
    await create(userId, "relationship:ravi@zeta.in", { role: "designer", since: "2024" });
    await create(userId, "relationship:jo.smith@startup.me", "friend");
    await create(userId, "relationship:zed@corp.app", "client");

    const titlesOf = async (query: string) =>
      itemsOf(await findNotes(userId, TIMEZONE, { query, limit: 10 })).map((note) => note.title);

    for (const query of [
      "invite to the launch",
      "dinner in the evening",
      "remind me about the launch",
      "what did the user say",
      "open the app since Monday",
    ]) {
      assert.deepEqual(await titlesOf(query), [], query);
    }

    assert.deepEqual(await titlesOf("who is my relationship with zed"), ["zed@corp.app"]);
    assert.deepEqual(await titlesOf("Will"), ["will@beta.com"]);
    assert.deepEqual(await titlesOf("Smith"), ["jo.smith@startup.me"]);

    for (const query of ["ravi@zeta.in", "zeta.in", "zeta", "ravi", "designer"]) {
      assert.deepEqual(await titlesOf(query), ["ravi@zeta.in"], query);
    }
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

    const { statements } = await storedUserNote(userId);
    assert.deepEqual(
      statements.map(({ text, state }) => [
        text,
        state.status,
        state.status === "retired" ? state.reason : null,
      ]),
      [
        ["Employer: Aco.", "superseded", null],
        ["Employer: Bco.", "superseded", null],
        ["Employer: Aco.", "retired", FORGOTTEN_REASON],
      ],
    );
    // The words are forgotten, so a reader does not give the first statement of them either.
    assert.deepEqual(
      (await userNote(userId)).statements.map((one) => one.text),
      ["Employer: Bco."],
    );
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

    assert.deepEqual(await getNote(other, TIMEZONE, { ref: note.ref }), { status: "not_found" });
    assert.deepEqual(
      itemsOf(await findNotes(other, TIMEZONE, { query: "priya@acme.com", limit: 10 })),
      [],
    );
  });
});
