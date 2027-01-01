import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, describe, test } from "node:test";

import type { TranscriptMessage } from "@alfred/ai";
import {
  BACKGROUND_SETTING_KEY,
  ianaTimezoneSchema,
  memoryPageEdit,
  MODEL_RESULT_MAX_BYTES,
  newStatementId,
  PLACE_SETTING_KEY,
  type NotePage,
} from "@alfred/contracts";
import { FORGOTTEN_REASON, type NoteStatement } from "@alfred/contracts/notes";
import { closeConnections, db, type DbTransaction } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { documents, notes, user, userFacts } from "@alfred/db/schemas";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  claimProducer,
  confirmFact,
  editNoteStatement,
  findNotes,
  forgetNoteStatement,
  getNote,
  listNotes,
  planClaimNotes,
  proposeFact,
  readConfirmedLines,
  readPageNotes,
  readUserNoteGrounding,
  recallActiveByKey,
  rejectFact,
  rejectNoteStatement,
  setNoteStatementPinned,
  writeNoteVersions,
} from "@alfred/assistant/knowledge";
import { settings } from "@alfred/assistant/settings";
import { isSystemNote, withUserNoteChange } from "../../src/execution/transcript-notes";
import { latestPins } from "../../src/knowledge/note-versions";
import { dbBackedSkip } from "../support/db-backed";

/**
 * A write of the memory page keeps the Notes current (owner decision, 2026-12-29; memory.md
 * section 5). The worst error is a prompt that states a value that the user corrected. Needs a
 * migrated `DATABASE_URL`.
 */
const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-claim-notes-";

const TIMEZONE = ianaTimezoneSchema.parse("Asia/Kolkata");

/** The migration that copies the confirmed place and Background text to Settings. */
const SETTINGS_MIGRATION = new URL(
  "../../../db/src/migrations/0214_settings_from_claims.sql",
  import.meta.url,
);

const createdUserIds: string[] = [];

async function seedUser(): Promise<string> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Test User", email: `${userId}@example.test` });

  return userId;
}

/** Seed a claim that the user said, with no statement in a Note. */
async function seedClaim(
  tx: DbTransaction,
  userId: string,
  key: string,
  value: unknown,
  status: "confirmed" | "proposed" = "confirmed",
) {
  const [fact] = await tx
    .insert(userFacts)
    .values({
      userId,
      key,
      value,
      confidence: 1,
      status,
      author: "user",
      evidence: [memoryPageEdit("create", new Date().toISOString())],
      producer: claimProducer({ pipeline: "test" }),
    })
    .returning();

  assert.ok(fact);

  return fact;
}

/** Seed a claim that the user said, and carry it into the Notes, as the seed script does. */
async function createIn(tx: DbTransaction, userId: string, key: string, value: unknown) {
  const fact = await seedClaim(tx, userId, key, value);
  const plan = await planClaimNotes(tx, userId);
  await writeNoteVersions(tx, plan, claimProducer({ pipeline: "test" }));

  return fact;
}

const create = (userId: string, key: string, value: unknown) =>
  db().transaction((tx) => createIn(tx, userId, key, value));

/** The active statement of the user Note with these words, as the target of an act. */
async function targetOf(userId: string, words: string) {
  const note = await storedUserNote(userId);

  const statement = note.statements.find(
    ({ text, state }) => state.status === "active" && text.includes(words),
  );

  assert.ok(statement, `no active statement has the words ${words}`);

  return { userId, noteId: note.noteId, statementId: statement.id };
}

/** Replace the words of the active statement that has `words`. */
async function edit(userId: string, words: string, text: string) {
  const act = { ...(await targetOf(userId, words)), text, newStatementId: newStatementId() };
  await db().transaction((tx) => editNoteStatement(tx, act));

  return act;
}

/** Extraction finds a value. It gives no proposal when the user ended that value before. */
const proposeFound = (userId: string, key: string, value: string) =>
  proposeFact({
    userId,
    key,
    value,
    confidence: 0.9,
    author: "agent",
    evidence: [{ kind: "observation", id: "obs_test" }],
    producer: claimProducer({ pipeline: "test" }),
  });

type Proposal = NonNullable<Awaited<ReturnType<typeof proposeFact>>>;

/** Confirm a proposal at the version that the user saw. */
const confirmSeen = ({ id: factId, userId, rowVersion: seenRowVersion }: Proposal) =>
  confirmFact({ factId, userId, seenRowVersion, exec: "own" });

/** Extraction finds a value, and the user confirms it. */
async function confirmFound(userId: string, key: string, value: string) {
  const proposal = await proposeFound(userId, key, value);
  assert.ok(proposal, `${key}: ${value}`);
  const confirmed = await confirmSeen(proposal);
  assert.equal(confirmed?.status, "confirmed");

  return confirmed;
}

/** The user confirms a proposal that Settings cannot take: each claim of the key stays as it is. */
async function refuseConfirm(userId: string, key: string, value: string) {
  const claims = () =>
    db()
      .select({ id: userFacts.id, status: userFacts.status, version: userFacts.rowVersion })
      .from(userFacts)
      .where(and(eq(userFacts.userId, userId), eq(userFacts.key, key)))
      .orderBy(userFacts.id);

  const proposal = await proposeFound(userId, key, value);
  assert.ok(proposal, `${key}: ${value}`);
  const before = await claims();
  assert.equal(await confirmSeen(proposal), null);
  assert.deepEqual(await claims(), before);
  assert.equal(await statusOf(proposal.id), "proposed");
}

/** Forget the active statement that has `words`. */
async function forget(userId: string, words: string) {
  const target = await targetOf(userId, words);
  await db().transaction((tx) => forgetNoteStatement(tx, target));
}

const statusOf = async (factId: string) =>
  (
    await db().select({ status: userFacts.status }).from(userFacts).where(eq(userFacts.id, factId))
  )[0]?.status;

/** The stored end of each statement: the reason of a retired one, or the status. */
const endsOf = async (userId: string) =>
  (await storedUserNote(userId)).statements.map(({ state }) =>
    state.status === "retired" ? state.reason : state.status,
  );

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
    await create(userId, "employer", "Oldco");
    assert.match((await readUserNoteGrounding(userId, TIMEZONE)).text, /Oldco/);

    const act = await edit(userId, "Oldco", "Works at Newco.");

    const { statements } = await userNote(userId);
    const [now, before] = statements;
    assert.deepEqual(
      statements.map((one) => [one.status, one.mark]),
      [
        ["active", "said_by_user"],
        ["superseded", "said_by_user"],
      ],
    );
    assert.equal(now?.id, act.newStatementId);
    assert.equal(before?.supersededBy, now.id);

    // A reader by key finds nothing, and never the old value.
    assert.deepEqual(await recallActiveByKey(userId, "employer"), []);
    assert.equal(await proposeFound(userId, "employer", "Oldco"), null);

    // A later sync of the claims does not bring the old words back.
    await create(userId, "relationship:ana@acme.com", "manager");
    const prompt = (await readUserNoteGrounding(userId, TIMEZONE)).text;
    assert.match(prompt, /Newco/);
    assert.doesNotMatch(prompt, /Oldco/);
  });

  test("forget and not true both end a statement, and only forget hides its words", async () => {
    const userId = await seedUser();
    await create(userId, "employer", "Oldco");
    await create(userId, "allergy", "peanut");
    const [employer, allergy] = [await targetOf(userId, "Oldco"), await targetOf(userId, "peanut")];

    await db().transaction(async (tx) => {
      await forgetNoteStatement(tx, employer);
      await rejectNoteStatement(tx, allergy);
      // A repeat of each act, and a different act on an ended statement, change nothing.
      await forgetNoteStatement(tx, allergy);
      await rejectNoteStatement(tx, employer);
    });

    // A later sync of the claims keeps both ends.
    await create(userId, "pet", "zebrafish");

    assert.deepEqual(
      (await storedUserNote(userId)).statements.map(({ state }) =>
        state.status === "retired" ? state.reason : state.status,
      ),
      [FORGOTTEN_REASON, "rejected", "active"],
    );
    assert.deepEqual(
      (await userNote(userId)).statements.map((one) => [one.text, one.status]),
      [
        ["Pet: zebrafish.", "active"],
        ["Allergy: peanut.", "rejected"],
      ],
    );
    assert.doesNotMatch((await readUserNoteGrounding(userId, TIMEZONE)).text, /Oldco|peanut/);
    assert.deepEqual(await recallActiveByKey(userId, "allergy"), []);

    assert.equal(await proposeFound(userId, "allergy", "peanut"), null);
  });

  test("an edit replaces each statement with the old words, and the new one takes the pin", async () => {
    const userId = await seedUser();
    await create(userId, "employer", "Oldco");
    await create(userId, "pet", "zebrafish");
    const first = await targetOf(userId, "Oldco");
    await edit(userId, "zebrafish", "employer: OLDCO.");
    await db().transaction((tx) => setNoteStatementPinned(tx, { ...first, pinned: true }));

    const act = await edit(userId, "OLDCO", "Employer: Newco.");
    const note = await storedUserNote(userId);

    assert.deepEqual(
      note.statements.filter(({ state }) => state.status === "active").map(({ text }) => text),
      ["Employer: Newco."],
    );
    assert.deepEqual(note.pinnedStatementIds, [act.newStatementId]);
    assert.doesNotMatch((await readUserNoteGrounding(userId, TIMEZONE)).text, /oldco/i);
    assert.deepEqual(await recallActiveByKey(userId, "employer"), []);
    assert.equal(await proposeFound(userId, "employer", "Oldco"), null);
  });

  test("forget and not true end each active statement and each proposal with the same words", async () => {
    const acts = [
      { act: forgetNoteStatement, end: FORGOTTEN_REASON },
      { act: rejectNoteStatement, end: "rejected" },
    ];

    for (const { act, end } of acts) {
      const userId = await seedUser();
      const fact = await create(userId, "employer", "Aco");
      await create(userId, "pet", "zebrafish");
      const other = await proposeFound(userId, "team", "Aco");

      // A proposal of the same words, from before the first claim.
      const same = await db().transaction((tx) =>
        seedClaim(tx, userId, "employer", "ACO", "proposed"),
      );

      // The same words about a person are a different statement.
      const person = await proposeFound(userId, "relationship:ana@acme.com", "manager");
      await edit(userId, "zebrafish", " employer: aco. ");

      const target = await targetOf(userId, "employer: aco.");
      await db().transaction((tx) => act(tx, target));
      assert.deepEqual(await endsOf(userId), [end, "superseded", end]);

      await create(userId, "allergy", "peanut");
      await edit(userId, "peanut", "Relationship to the user: manager.");
      const manager = await targetOf(userId, "manager");
      await db().transaction((tx) => act(tx, manager));

      assert.equal((await readUserNoteGrounding(userId, TIMEZONE)).text, "");
      assert.equal(await statusOf(fact.id), "rejected");
      assert.equal(await statusOf(same.id), "rejected");
      assert.ok(other && person);
      assert.equal(await statusOf(other.id), "proposed");
      assert.equal(await statusOf(person.id), "proposed");
    }
  });

  test("extraction does not propose the words of an edit that the user ended or replaced", async () => {
    for (const act of [forgetNoteStatement, rejectNoteStatement]) {
      const userId = await seedUser();
      await create(userId, "employer", "Oldco");
      await edit(userId, "Oldco", "Employer: Newco.");
      // The Note holds the words, so a proposal of them is a duplicate.
      assert.equal(await proposeFound(userId, "employer", "Newco"), null);

      const target = await targetOf(userId, "Newco");
      await db().transaction((tx) => act(tx, target));
      assert.equal(await proposeFound(userId, "employer", "NEWCO"), null);
      assert.ok(await proposeFound(userId, "employer", "Thirdco"));
    }

    const userId = await seedUser();
    await create(userId, "employer", "Oldco");
    await edit(userId, "Oldco", "Employer: Newco.");
    await edit(userId, "Newco", "Employer: Lastco.");
    assert.equal(await proposeFound(userId, "employer", "Newco"), null);

    // A newer claim replaced this value, and no act of the user is against it.
    await confirmFound(userId, "team", "Blue");
    await confirmFound(userId, "team", "Red");
    assert.ok(await proposeFound(userId, "team", "Blue"));
  });

  test("a value that is a number in text keeps its form, so a forget and a setting hold it", async () => {
    const userId = await seedUser();
    await confirmFound(userId, "birthday", "1990");
    const [stored] = await recallActiveByKey(userId, "birthday");
    assert.equal(stored?.value, "1990");
    await forget(userId, "1990");
    assert.equal(await proposeFound(userId, "birthday", "1990"), null);

    await confirmFound(userId, "bio_summary", "1990");
    assert.equal((await settings({ userId }).get(BACKGROUND_SETTING_KEY))?.value, "1990");
    assert.match((await readUserNoteGrounding(userId, TIMEZONE)).front, /field="background">1990</);
  });

  test("an act on a Note of another user changes nothing", async () => {
    const [owner, other] = [await seedUser(), await seedUser()];
    await create(owner, "employer", "Ownerco");
    const target = { ...(await targetOf(owner, "Ownerco")), userId: other };

    await db().transaction((tx) => forgetNoteStatement(tx, target));

    assert.equal((await storedUserNote(owner)).version, 1);
  });

  test("the pinned lines come before the others, and each group has the order of the Note", async () => {
    const userId = await seedUser();
    await create(userId, "allergy", "peanut");
    await create(userId, "pet", "zebrafish");

    const order = async () =>
      [...(await readUserNoteGrounding(userId, TIMEZONE)).front.matchAll(/peanut|zebrafish|tea/g)]
        .map(([word]) => word)
        .join(" ");

    await growUserNote(userId, 1, () => ({ text: "Drinks tea." }));
    assert.equal(await order(), "peanut zebrafish tea");

    // The pins are not in the order of the Note.
    for (const words of ["tea", "zebrafish"]) {
      const target = await targetOf(userId, words);
      await db().transaction((tx) => setNoteStatementPinned(tx, { ...target, pinned: true }));
    }

    assert.equal(await order(), "zebrafish tea peanut");
  });

  test("a pinned statement goes in the front first, and a pin that does not fit is refused", async () => {
    const userId = await seedUser();
    await create(userId, "allergy", "peanut");

    // Newer, from the user, and together larger than the front.
    await growUserNote(userId, 40, (index) => ({ text: `Item ${index}: ${"word ".repeat(190)}` }));
    assert.doesNotMatch((await readUserNoteGrounding(userId, TIMEZONE)).front, /peanut/);

    const pin = async (words: string, pinned = true) => {
      const target = await targetOf(userId, words);
      await db().transaction((tx) => setNoteStatementPinned(tx, { ...target, pinned }));
    };

    const page = async () => {
      const [note] = await db().transaction((tx) => readPageNotes(tx, userId));
      assert.ok(note && note.pinRoom !== null);

      return { ...note, pinRoom: note.pinRoom };
    };

    await pin("peanut");
    const { front } = await readUserNoteGrounding(userId, TIMEZONE);
    assert.match(front, /peanut/);
    // The pinned line goes before each other line.
    assert.match(front.split("\n")[0] ?? "", /peanut/);

    // The pin moves to the new words of an edit, and a write of a claim keeps it.
    await edit(userId, "peanut", "Allergic to cashew nuts.");
    await create(userId, "pet", "zebrafish");
    assert.match((await readUserNoteGrounding(userId, TIMEZONE)).front, /cashew/);

    // Each pin takes its size from the room that the page shows, and the server refuses at the same point.
    let pinned = 0;

    for (let index = 0; index < 40; index += 1) {
      const { pinRoom, statements } = await page();
      const next = statements.find(({ text }) => text.startsWith(`Item ${index}:`));
      assert.ok(next);

      if (next.size > pinRoom) {
        await assert.rejects(pin(`Item ${index}:`), /do not fit/);
        break;
      }

      await pin(`Item ${index}:`);
      assert.equal((await page()).pinRoom, pinRoom - next.size);
      pinned += 1;
    }

    assert.ok(pinned > 5 && pinned < 40, `${pinned} statements are pinned`);

    // One pin less gives the room back.
    await pin("Item 0:", false);
    await pin(`Item ${pinned}:`);

    // A statement that ends loses its pin.
    const cashew = await targetOf(userId, "cashew");
    await db().transaction((tx) => forgetNoteStatement(tx, cashew));
    const { pinnedStatementIds } = await storedUserNote(userId);
    assert.equal(pinnedStatementIds?.length, pinned);
    assert.ok(!pinnedStatementIds.includes(cashew.statementId));
  });

  test("a rejection leaves the prompt and stays in the Note", async () => {
    const userId = await seedUser();
    const fact = await create(userId, "employer", "Wrongco");

    await forget(userId, "Wrongco");
    assert.equal(await statusOf(fact.id), "rejected");
    // A later write makes a new plan, which must not change the forgotten statement again.
    await create(userId, "relationship:ana@acme.com", "manager");

    const note = await storedUserNote(userId);
    assert.equal(note.version, 2);
    assert.deepEqual(
      note.statements.map((one) => [one.text, one.state]),
      [
        [
          "Employer: Wrongco.",
          // The act wrote this version, so the two have one time.
          { status: "retired", reason: FORGOTTEN_REASON, at: note.createdAt.toISOString() },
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
      key: "allergy",
      value: { food: "peanut" },
      confidence: 0.9,
      author: "agent",
      evidence: [{ kind: "web_page", url: "https://me.example.test" }],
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

  test("a confirmed claim whose source is gone cites the confirm, and the user can forget it", async () => {
    const userId = await seedUser();
    // No row has the id of this observation.
    const proposal = await proposeFound(userId, "employer", "Acme");
    assert.ok(proposal);
    const { id: factId, rowVersion: seenRowVersion } = proposal;
    await confirmFact({ factId, userId, seenRowVersion, exec: "own" });

    const [statement] = (await userNote(userId)).statements;
    assert.equal(statement?.mark, "confirmed_by_user");
    assert.deepEqual(
      statement.citations.map((one) => one.kind === "user_edit" && one.action),
      ["confirm"],
    );

    const target = await targetOf(userId, "Acme");
    await db().transaction((tx) => forgetNoteStatement(tx, target));
    assert.deepEqual(await recallActiveByKey(userId, "employer"), []);

    // The source can also go after the confirm. The next write of the page removes its citation.
    const [document] = await db()
      .insert(documents)
      .values({
        userId,
        source: "gmail",
        sourceId: randomUUID(),
        content: "Blue joins.",
        contentHash: randomUUID(),
      })
      .returning({ id: documents.id });

    assert.ok(document);

    const team = await proposeFact({
      userId,
      key: "team",
      value: "Blue",
      confidence: 0.9,
      author: "agent",
      evidence: [{ kind: "document", id: document.id }],
      producer: claimProducer({ pipeline: "test" }),
    });

    assert.ok(team);
    await confirmSeen(team);

    const blue = async () => {
      const found = (await storedUserNote(userId)).statements.find(({ text }) =>
        text.includes("Blue"),
      );

      assert.ok(found);

      return { ...found, citations: found.citations.map((one) => one.kind) };
    };

    const before = await blue();
    assert.deepEqual(before.citations, ["document", "user_edit"]);
    await db().delete(documents).where(eq(documents.id, document.id));
    await create(userId, "pet", "zebrafish");
    assert.deepEqual(await blue(), { ...before, citations: ["user_edit"] });
  });

  test("a confirmed place and background go to Settings, and no Note gets a copy", async () => {
    const userId = await seedUser();

    const confirm = (key: string, value: string) => confirmFound(userId, key, value);
    const place = async () => (await settings({ userId }).get(PLACE_SETTING_KEY))?.value;

    // A country alone is not a place. It completes the city that the setting holds.
    await refuseConfirm(userId, "home_country", "Nepal");
    assert.equal(await place(), undefined);
    await confirm("home_city", "Pune");
    assert.equal(await place(), "Pune");
    await confirm("home_country", "India");
    assert.equal(await place(), "Pune, India");
    await confirm("bio_summary", "Builds Alfred.");

    assert.deepEqual(itemsOf(await listNotes(userId, TIMEZONE, { limit: 10 })), []);
    const before = await readUserNoteGrounding(userId, TIMEZONE);
    assert.equal(
      before.front,
      [
        '- (set_by_user; home place) <untrusted source="model" field="home place">Pune, India</untrusted>',
        '- (set_by_user; background) <untrusted source="model" field="background">Builds Alfred.</untrusted>',
      ].join("\n"),
    );

    // A run that started before a change in Settings gets the new place.
    await settings({ userId }).set(PLACE_SETTING_KEY, "Goa");

    const { transcript } = withUserNoteChange(
      [{ role: "user", content: before.text }],
      { pinned: before.front, told: before.front },
      await readUserNoteGrounding(userId, TIMEZONE),
    );

    assert.match(lastNoteOf(transcript), /Goa/);

    // A country never changes a place that the user set after the confirm of the city.
    await refuseConfirm(userId, "home_country", "Portugal");
    assert.equal(await place(), "Goa");
  });

  test("a confirm that its setting cannot take changes nothing, and a new country replaces the old one", async () => {
    const userId = await seedUser();
    const place = async () => (await settings({ userId }).get(PLACE_SETTING_KEY))?.value;

    await confirmFound(userId, "home_city", "Paris");
    await refuseConfirm(userId, "home_city", "x".repeat(101));
    await refuseConfirm(userId, "home_country", "x".repeat(99));
    await refuseConfirm(userId, "bio_summary", "x".repeat(2_001));
    assert.equal(await place(), "Paris");

    await confirmFound(userId, "home_city", "Springfield");
    await confirmFound(userId, "home_country", "United States");
    assert.equal(await place(), "Springfield, United States");
    await confirmFound(userId, "home_country", "Canada");
    assert.equal(await place(), "Springfield, Canada");

    // The user typed this country, and no claim gave it.
    await settings({ userId }).set(PLACE_SETTING_KEY, "Springfield, Ohio");
    await refuseConfirm(userId, "home_country", "Mexico");
    assert.equal(await place(), "Springfield, Ohio");
  });

  for (const key of ["home_city", "current_location"]) {
    test(`no reader gives an older ${key} statement, whose value is in Settings now`, async () => {
      const userId = await seedUser();
      await create(userId, "employer", "Oldco");
      const city = await db().transaction((tx) => seedClaim(tx, userId, key, "Pune"));
      // A Note from before the rule holds the city.
      await growUserNote(userId, 1, () => ({ claimId: city.id, text: "Home: Pune." }));

      const given = async () =>
        JSON.stringify([
          await readUserNoteGrounding(userId, TIMEZONE),
          await db().transaction((tx) => readPageNotes(tx, userId)),
          itemsOf(await listNotes(userId, TIMEZONE, { limit: 10 })),
          itemsOf(await findNotes(userId, TIMEZONE, { query: "Pune Oldco", limit: 10 })),
          await userNote(userId),
          await readConfirmedLines(userId, 10),
        ]);

      const before = await given();
      assert.match(before, /Oldco/);
      assert.doesNotMatch(before, /Pune/);

      // The next write of a claim ends the statement, and its history stays out too.
      await create(userId, "pet", "zebrafish");
      assert.deepEqual(
        (await storedUserNote(userId)).statements.map(({ state }) =>
          state.status === "retired" ? state.reason : state.status,
        ),
        ["active", "source_owned", "active"],
      );
      assert.doesNotMatch(await given(), /Pune/);
    });
  }

  for (const { damaged, field } of [
    { damaged: "person", field: "trueUntil" },
    { damaged: "user", field: "trueFrom" },
  ] as const) {
    test(`a ${damaged} Note with a wrong ${field} costs that Note only, and its claims wait`, async () => {
      const userId = await seedUser();
      await create(userId, "pet", "zebrafish");
      await create(userId, "relationship:mira@example.com", "manager");

      const claims = {
        user: await proposeFound(userId, "favorite_tea", "assam"),
        person: await proposeFound(userId, "relationship:mira@example.com", "friend"),
      };

      const car = await proposeFound(userId, "car", "blue");
      assert.ok(claims.user && claims.person && car);

      const [waits, moves] =
        damaged === "user" ? [claims.user, claims.person] : [claims.person, claims.user];

      const words = {
        user: { old: /zebrafish/, new: /assam/ },
        person: { old: /manager/, new: /friend/ },
      };

      const other = damaged === "user" ? "person" : "user";

      const setField = (value: string) =>
        db()
          .update(notes)
          .set({
            statements: sql`jsonb_set(${notes.statements}, ${`{0,${field}}`}::text[], ${value}::jsonb)`,
          })
          .where(
            and(
              eq(notes.userId, userId),
              isNull(notes.supersededAt),
              eq(notes.subject, damaged === "user" ? "user" : "thing"),
            ),
          );

      const given = async () =>
        JSON.stringify([
          await readUserNoteGrounding(userId, TIMEZONE),
          await db().transaction((tx) => readPageNotes(tx, userId)),
          itemsOf(await listNotes(userId, TIMEZONE, { limit: 10 })),
          itemsOf(await findNotes(userId, TIMEZONE, { query: "assam friend", limit: 10 })),
          await readConfirmedLines(userId, 10),
        ]);

      await setField('"not a date"');
      assert.equal((await confirmSeen(waits))?.status, "confirmed");
      assert.equal((await confirmSeen(moves))?.status, "confirmed");
      await rejectFact({ factId: car.id, userId, seenRowVersion: car.rowVersion, exec: "own" });
      assert.equal(await statusOf(car.id), "rejected");

      const during = await given();
      assert.match(during, words[other].new);
      assert.doesNotMatch(during, words[damaged].old);
      assert.doesNotMatch(during, words[damaged].new);

      // The next write after a repair moves the claim that waited. No second Note of the subject started.
      await setField("null");
      await create(userId, "sport", "tennis");
      assert.match(await given(), words[damaged].new);

      const current = await db()
        .select({ id: notes.id })
        .from(notes)
        .where(and(eq(notes.userId, userId), isNull(notes.supersededAt)));

      assert.equal(current.length, 2);
    });
  }

  test("the pins that a reader gets belong to the version that it read", async () => {
    const userId = await seedUser();
    await create(userId, "allergy", "peanut");
    await create(userId, "pet", "zebrafish");
    const [allergy, pet] = [await targetOf(userId, "peanut"), await targetOf(userId, "zebrafish")];

    const pin = async (target: typeof pet) => {
      await db().transaction((tx) => setNoteStatementPinned(tx, { ...target, pinned: true }));

      return storedUserNote(userId);
    };

    const first = await pin(allergy);
    const second = await pin(pet);

    assert.deepEqual(await latestPins(db(), first), [allergy.statementId]);
    assert.deepEqual(await latestPins(db(), second), [allergy.statementId, pet.statementId]);

    // A writer that did not know the pins stored null. The list before it counts, and not a later one.
    await db().update(notes).set({ pinnedStatementIds: null }).where(eq(notes.id, first.id));
    assert.deepEqual(await latestPins(db(), { ...first, pinnedStatementIds: null }), []);
    await db().update(notes).set({ pinnedStatementIds: null }).where(eq(notes.id, second.id));
    await db()
      .update(notes)
      .set({ pinnedStatementIds: [allergy.statementId] })
      .where(eq(notes.id, first.id));
    assert.deepEqual(await latestPins(db(), { ...second, pinnedStatementIds: null }), [
      allergy.statementId,
    ]);
  });

  test("the migration copies the confirmed values to Settings, and keeps what the user set", async () => {
    const [full, set, partial] = [await seedUser(), await seedUser(), await seedUser()];
    const migration = sql.raw(readFileSync(SETTINGS_MIGRATION, "utf8"));
    const rollback = new Error("roll back");

    // The migration reads each user of the database, so the test keeps none of its writes.
    const run = db().transaction(async (tx) => {
      const valuesOf = async (userId: string) => {
        const store = settings({ userId, exec: tx });

        return [
          (await store.get(PLACE_SETTING_KEY))?.value,
          (await store.get(BACKGROUND_SETTING_KEY))?.value,
        ];
      };

      await seedClaim(tx, full, "home_city", " Pune ");
      await seedClaim(tx, full, "home_country", "India");
      await seedClaim(tx, full, "bio_summary", "Builds Alfred.");
      await seedClaim(tx, set, "home_city", "Pune");
      await settings({ userId: set, exec: tx }).set(PLACE_SETTING_KEY, "Goa");
      await seedClaim(tx, partial, "home_country", "India");
      await seedClaim(tx, partial, "home_city", "Pune", "proposed");
      await seedClaim(tx, partial, "bio_summary", "x".repeat(2001));

      await tx.execute(migration);
      // A second run changes nothing.
      await tx.execute(migration);

      assert.deepEqual(await valuesOf(full), ["Pune, India", "Builds Alfred."]);
      assert.deepEqual(await valuesOf(set), ["Goa", undefined]);
      assert.deepEqual(await valuesOf(partial), [undefined, undefined]);
      throw rollback;
    });

    await assert.rejects(run, (error) => error === rollback);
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
        await createIn(tx, userId, "employer", "Ghostco");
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
    await create(userId, "employer", "First");
    const second = await edit(userId, "First", "Works at Second.");
    await edit(userId, "Second", "Works at Third.");
    const { version } = await storedUserNote(userId);

    await db().transaction((tx) => editNoteStatement(tx, second));

    assert.equal((await storedUserNote(userId)).version, version);
    assert.match((await readUserNoteGrounding(userId, TIMEZONE)).text, /Third/);
  });

  test("a forgotten value that the user said two times goes from every reader", async () => {
    const userId = await seedUser();
    await create(userId, "employer", "Aco");
    await edit(userId, "Aco", "Employer: Bco.");
    await edit(userId, "Bco", "Employer: Aco.");
    const target = await targetOf(userId, "Aco");
    await db().transaction((tx) => forgetNoteStatement(tx, target));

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
    await create(userId, "allergy", "peanut");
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
    await create(userId, "pet", "zebrafish");
    const before = await readUserNoteGrounding(userId, TIMEZONE);
    assert.match(before.front, /zebrafish/);
    const run = { pinned: before.front, told: before.front };
    const opening: TranscriptMessage[] = [{ role: "user", content: before.text }];

    await forget(userId, "peanut");
    const hiddenGone = await readUserNoteGrounding(userId, TIMEZONE);
    assert.notEqual(hiddenGone.text, before.text);
    assert.deepEqual(withUserNoteChange(opening, run, hiddenGone), {
      transcript: opening,
      userNote: run,
    });

    // A shown one goes, while others stay hidden. The note does not repeat the forgotten words.
    await forget(userId, "zebrafish");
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
    await create(userId, "allergy", "peanut");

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
    await forget(userId, "peanut");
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
