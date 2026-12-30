import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import type { TranscriptMessage } from "@alfred/ai";
import { ianaTimezoneSchema, MODEL_RESULT_MAX_BYTES, type NotePage } from "@alfred/contracts";
import { FORGOTTEN_REASON, type NoteStatement } from "@alfred/contracts/notes";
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
import { isSystemNote, withUserNoteChange } from "../../src/execution/transcript-notes";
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

/**
 * Put `count` statements after the ones of the current user Note. It changes the stored version in
 * place, and a writer never does that: a writer makes a new version. `change` gives the parts that
 * differ from the first statement.
 */
async function growUserNote(
  userId: string,
  count: number,
  change: (index: number) => Partial<NoteStatement>,
) {
  const note = await storedUserNote(userId);
  const [first] = note.statements;
  assert.ok(first);

  const added = Array.from({ length: count }, (_, index): NoteStatement => {
    const id = `st_${String(index).padStart(12, "0")}` as const;

    return { ...first, claimId: undefined, id, ...change(index) };
  });

  await db()
    .update(notes)
    .set({ statements: [...note.statements, ...added] })
    .where(eq(notes.id, note.id));

  return note.noteId;
}

function lastNoteOf(transcript: readonly TranscriptMessage[]): string {
  const last = transcript.at(-1);
  assert.ok(isSystemNote(last));

  return last.content;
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
    assert.match((await readUserNoteGrounding(userId, TIMEZONE)).text, /Oldco/);

    await editFact({ factId: old.id, userId, newValue: "Newco", exec: "own" });

    const { statements } = await userNote(userId);
    const [now, before] = statements;
    assert.deepEqual(
      statements.map((one) => one.status),
      ["active", "superseded"],
    );
    assert.equal(before?.supersededBy, now?.id);

    const prompt = (await readUserNoteGrounding(userId, TIMEZONE)).text;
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

    assert.equal((await readUserNoteGrounding(userId, TIMEZONE)).text, "");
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

    const prompt = (await readUserNoteGrounding(userId, TIMEZONE)).text;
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
    assert.match((await readUserNoteGrounding(userId, TIMEZONE)).text, /Oldco/);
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
    assert.match((await readUserNoteGrounding(userId, TIMEZONE)).text, /Third/);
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

    // Large Notes end a page before its limit, so the size rule for the model cuts none of them.
    const large = await seedUser();

    for (const name of ["ana", "ben", "cho", "dev", "eli"]) {
      await create(large, `relationship:${name}@acme.com`, "colleague ".repeat(2_000).trim());
    }

    const seen: string[] = [];
    let cursor: string | undefined;

    do {
      const page = await listNotes(large, TIMEZONE, { limit: 30, cursor });
      assert.ok(page.status === "listed");
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < MODEL_RESULT_MAX_BYTES);
      seen.push(...page.items.map((note) => note.title));
      cursor = page.next ?? undefined;
    } while (cursor);

    assert.equal(seen.length, 5);
    assert.equal(new Set(seen).size, 5);
  });

  test("a large user Note gives the prompt its front, and one line counts the rest", async () => {
    const userId = await seedUser();
    const peanut = await create(userId, "allergy", "peanut");
    const small = await readUserNoteGrounding(userId, TIMEZONE);
    assert.doesNotMatch(small.text, /not shown/);

    // The last one that the user said is larger than the front, and a pair is across the cut.
    const long = `${"<".repeat(999)}\u{1F600}${"x".repeat(13_000)}`;

    // The unconfirmed ones are the newest and the shortest, so each one could take a free place.
    const ref = await growUserNote(userId, 160, (index) => ({
      mark: index < 120 ? "user_said" : "concluded",
      text:
        index < 119
          ? `Item ${String(index).padStart(3, "0")}: ${"word ".repeat(31)}`
          : index === 119
            ? long
            : "Tea.",
    }));

    const large = await readUserNoteGrounding(userId, TIMEZONE);
    const lines = large.front.split("\n");
    const chars = lines.join("").length;
    assert.ok(chars <= 12_000 && chars > 11_500, `the front has ${chars} characters`);
    assert.ok(large.text.includes(`\n\n${large.front}\n\n`));

    // The newest that the user said stay, in the order of the Note. The oldest one leaves.
    assert.ok(lines.every((line) => line.startsWith("- (said_by_user")));
    assert.deepEqual(
      lines.slice(0, -1).map((line) => Number(/Item (\d+):/.exec(line)?.[1])),
      Array.from({ length: lines.length - 1 }, (_, index) => 120 - lines.length + index),
    );
    assert.equal(
      lines.at(-1),
      `- (said_by_user; cut, the first 999 of ${long.length} characters) <untrusted source="model" field="note statement">${"&lt;".repeat(999)}</untrusted>`,
    );

    const [, shownRef, hidden, fromUser] =
      /`ref` (\S+)\. .*not shown: (\d+)\. The user said or confirmed (\d+) of them/.exec(
        large.text,
      ) ?? [];

    assert.equal(shownRef, ref);
    assert.equal(Number(hidden), 161 - lines.length);
    assert.equal(Number(fromUser), 121 - lines.length);

    // The run knows the newest statement and one hidden one. The hidden one goes: it needs no note.
    const pet = await create(userId, "pet", "zebrafish");
    const before = await readUserNoteGrounding(userId, TIMEZONE);
    assert.match(before.front, /zebrafish/);
    const run = { pinned: before.front, told: before.front };
    const opening: TranscriptMessage[] = [{ role: "user", content: before.text }];

    await rejectFact({ factId: peanut.id, userId, exec: "own" });
    const hiddenGone = await readUserNoteGrounding(userId, TIMEZONE);
    assert.notEqual(hiddenGone.text, before.text);
    assert.deepEqual(withUserNoteChange(opening, run, hiddenGone), {
      transcript: opening,
      userNote: run,
    });

    // A shown one goes, while others stay hidden. The note does not repeat the forgotten words.
    await rejectFact({ factId: pet.id, userId, exec: "own" });
    const shownGone = await readUserNoteGrounding(userId, TIMEZONE);
    assert.match(shownGone.text, /not shown/);
    const told = withUserNoteChange(opening, run, shownGone);
    const note = lastNoteOf(told.transcript);
    assert.equal(told.transcript.length, 2);
    assert.ok(note.includes(shownGone.text));
    assert.match(note, /Do not use a statement of an earlier version that is not here/);
    assert.doesNotMatch(note, /zebrafish/i);

    // The next step sends nothing. After a compaction removed the note, it goes in again. A longer
    // front that contains this one is a different front, and so is a message that is not a note.
    assert.deepEqual(withUserNoteChange(told.transcript, told.userNote, shownGone), told);

    const longer = { front: `${shownGone.front}\n- more`, text: `${shownGone.front}\n- more` };
    const others = withUserNoteChange(opening, run, longer).transcript;

    for (const left of [opening, others, [{ role: "user", content: note.slice(1) } as const]]) {
      const again = withUserNoteChange([...left], told.userNote, shownGone);
      assert.ok(lastNoteOf(again.transcript).endsWith(note));
    }

    // The Note goes back to the front in the instructions, and later it has no statement.
    const back = withUserNoteChange(told.transcript, told.userNote, before);
    assert.notDeepEqual(back.transcript, told.transcript);
    assert.deepEqual(back.userNote, run);
    assert.deepEqual(withUserNoteChange(back.transcript, back.userNote, before), back);

    const empty = withUserNoteChange(opening, run, { front: "", text: "" });
    assert.match(lastNoteOf(empty.transcript), /shows no statement/);
    assert.deepEqual(
      withUserNoteChange(empty.transcript, empty.userNote, { front: "", text: "" }),
      empty,
    );

    // An older build stored the full block. Its run gets one more note, and then no other.
    const old = withUserNoteChange(opening, { pinned: before.text, told: before.text }, before);
    assert.equal(old.transcript.length, 2);
    assert.deepEqual(withUserNoteChange(old.transcript, old.userNote, before), old);
  });

  test("a search gives the statement that matches first, and the total", async () => {
    const userId = await seedUser();
    await create(userId, "allergy", "peanut");
    // Newer than the best match, and each one matches one word of the longer query.
    await growUserNote(userId, 20, (index) => ({
      text: index < 8 ? `Dinner ${index} was good.` : `Item ${index}.`,
      mark: index === 3 || index === 12 ? "user_said" : "concluded",
    }));

    const search = async (query: string) => {
      const [found] = itemsOf(await findNotes(userId, TIMEZONE, { query, limit: 10 }));
      assert.ok(found);
      assert.equal(found.statementsCurrent, 21);

      return {
        matched: found.statementsMatched,
        texts: found.statements.map((one) => one.text),
      };
    };

    // The best match, then the equal matches: from the user first, and then the newest.
    assert.deepEqual(await search("peanut allergy dinner"), {
      matched: 9,
      texts: [
        "Allergy: peanut.",
        ...[3, 7, 6, 5, 4, 2, 1].map((index) => `Dinner ${index} was good.`),
      ],
    });
    assert.deepEqual(await search("peanut"), {
      matched: 1,
      texts: [
        "Allergy: peanut.",
        "Item 12.",
        "Dinner 3 was good.",
        ...[19, 18, 17, 16, 15].map((index) => `Item ${index}.`),
      ],
    });

    const [listed] = itemsOf(await listNotes(userId, TIMEZONE, { limit: 10 }));
    assert.ok(listed);
    assert.equal("statementsMatched" in listed, false);
  });

  test("the pages of a Note give each statement one time, and a change ends the cursor", async () => {
    const userId = await seedUser();
    const fact = await create(userId, "allergy", "peanut");

    const changeOf = (index: number, words: string): Partial<NoteStatement> => ({
      text: `Item ${index}.${words}`,
      state:
        index % 2 === 0
          ? { status: "active" }
          : { status: "retired", reason: "old", at: new Date().toISOString() },
    });

    /** Read each page of a Note with 120 statements, and give the cursors between the pages. */
    const readPages = async (reader: string, ref: string) => {
      const seen: { id: string; status: string }[] = [];
      const cursors: string[] = [];
      let cursor: string | undefined;

      do {
        const page = await getNote(reader, TIMEZONE, { ref, cursor });
        assert.ok(page.status === "found");
        assert.equal(page.note.statementsTotal, 120);
        // A larger page loses its middle statements on the way to the model.
        assert.ok(Buffer.byteLength(JSON.stringify(page)) < MODEL_RESULT_MAX_BYTES);
        seen.push(...page.note.statements);
        cursor = page.next ?? undefined;

        if (cursor) cursors.push(cursor);
      } while (cursor);

      assert.equal(new Set(seen.map((one) => one.id)).size, 120);
      assert.deepEqual(
        seen.map((one) => one.status),
        [...Array<string>(61).fill("active"), ...Array<string>(59).fill("retired")],
      );

      return cursors;
    };

    const ref = await growUserNote(userId, 119, (index) => changeOf(index, ""));
    const cursors = await readPages(userId, ref);
    assert.equal(cursors.length, 2);

    // Long statements end a page before its 50 statements. A letter here has two bytes.
    const longUserId = await seedUser();
    await create(longUserId, "allergy", "peanut");
    const words = " été".repeat(375);
    await readPages(longUserId, await growUserNote(longUserId, 119, (i) => changeOf(i, words)));

    // An old cursor must not give a statement that the user told Alfred to forget.
    await rejectFact({ factId: fact.id, userId, exec: "own" });
    const old = await getNote(userId, TIMEZONE, { ref, cursor: cursors[0] });
    assert.equal(old.status, "unknown_cursor");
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
