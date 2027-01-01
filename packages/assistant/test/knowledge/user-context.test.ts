import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import {
  BACKGROUND_SETTING_KEY,
  memoryPageEdit,
  ianaTimezoneSchema,
  newStatementId,
  PLACE_SETTING_KEY,
  UNCONFIRMED_CLAIM_LABEL,
} from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import { memoryChunks, notes, user, userFacts } from "@alfred/db/schemas";
import { eq, inArray, like } from "drizzle-orm";

import {
  appendObservationFamilyMember,
  editNoteStatement,
  readConfirmedLines,
  readUserContext,
  readUserLocation,
  reduceGmailDocument,
} from "@alfred/assistant/knowledge";
import { settings } from "@alfred/assistant/settings";
import { dbBackedSkip } from "../support/db-backed";

/**
 * `readUserContext` bounded slice. Needs a migrated `DATABASE_URL`.
 * The people section ranks the recently mailed addresses, or reads a focus. What the user stands
 * behind always fits, so a flood of proposals cannot evict it.
 */
const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-uctx-";

const createdUserIds: string[] = [];

function freshUserId(): string {
  const id = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(id);

  return id;
}

async function seedUser(): Promise<string> {
  const userId = freshUserId();
  await db()
    .insert(user)
    .values({ id: userId, name: "Test User", email: `${userId}@example.test` });

  return userId;
}

/** Put a sent Gmail message through the production activity writer. */
async function seedSentMail(
  userId: string,
  recipients: ReadonlyArray<{ name: string; address: string; sentAt: Date }>,
): Promise<void> {
  const observations = recipients.flatMap(({ name, address, sentAt }, index) => {
    const id = `mail-${index}`;

    return reduceGmailDocument({
      id,
      userId,
      raw: null,
      metadata: { from: `${userId}@example.test`, to: `${name} <${address}>`, isSent: true },
      sourceId: id,
      sourceThreadId: null,
      title: null,
      accountId: null,
      authoredAt: sentAt,
    }).observations;
  });

  await Promise.all(observations.map((observation) => appendObservationFamilyMember(observation)));
}

interface SeedFact {
  key: string;
  value: unknown;
  confidence: number;
  /** Lower = older. Drives recency ordering within the same confidence. */
  ageMinutes: number;
  /** Default `agent`: a claim from a mail that the user confirmed. */
  author?: "user" | "agent";
  /** Default `confirmed`. */
  status?: "confirmed" | "proposed";
}

const TEST_PRODUCER = { pipeline: "test", runId: null, commit: null, model: null };

/** The evidence of a seeded claim (ADR-0123): a confirmed agent claim carries the user's confirm. */
function seedEvidence(author: "user" | "agent", status: "confirmed" | "proposed", at: Date) {
  if (author === "user") {
    return [{ kind: "chat_message" as const, id: "msg_test" }];
  }

  const mail = { kind: "document" as const, id: "doc_test" };

  const confirm = {
    kind: "user_edit" as const,
    surface: "memory_page" as const,
    action: "confirm" as const,
    at: at.toISOString(),
  };

  return status === "confirmed" ? [mail, confirm] : [mail];
}

async function seedFacts(userId: string, specs: SeedFact[]): Promise<void> {
  const base = Date.now();
  await db()
    .insert(userFacts)
    .values(
      specs.map((spec) => {
        const ts = new Date(base - spec.ageMinutes * 60_000);
        const author = spec.author ?? "agent";
        const status = spec.status ?? "confirmed";

        return {
          userId,
          key: spec.key,
          value: spec.value,
          confidence: spec.confidence,
          status,
          author,
          evidence: seedEvidence(author, status, ts),
          producer: TEST_PRODUCER,
          createdAt: ts,
          updatedAt: ts,
        };
      }),
    );
}

/** Put a user Note with these statements, which the user said, from the oldest to the newest. */
async function seedUserNote(userId: string, texts: readonly string[]) {
  const noteId = `note_${randomUUID()}`;

  const statements = texts.map((text) => ({
    id: newStatementId(),
    text,
    mark: "user_said" as const,
    state: { status: "active" as const },
    citations: [memoryPageEdit("create", new Date().toISOString())],
    trueFrom: null,
    trueUntil: null,
  }));

  await db().insert(notes).values({
    userId,
    noteId,
    version: 1,
    subject: "user",
    title: "The user",
    statements,
    producer: TEST_PRODUCER,
  });

  return { noteId, statements };
}

/** Insert memory chunks directly; `recent_memory` orders by `createdAt`, so no embedding is needed. */
async function seedMemoryChunks(
  userId: string,
  specs: Array<{ kind: string; content: string }>,
): Promise<void> {
  await db()
    .insert(memoryChunks)
    .values(
      specs.map((spec) => ({
        userId,
        kind: spec.kind,
        content: spec.content,
        contentHash: createHash("sha256").update(spec.content).digest("hex"),
      })),
    );
}

describe("readUserContext (DB-backed)", { skip: SKIP }, () => {
  before(async () => {
    // Clear any rows a previously-crashed run left behind.
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
  });

  after(async () => {
    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeConnections();
  });

  test("ranks people by the last sent mail", async () => {
    const userId = await seedUser();
    await seedSentMail(userId, [
      { name: "Aaron Aardvark", address: "aaron@example.test", sentAt: new Date("2026-09-05") },
      { name: "Mallory Mid", address: "mallory@example.test", sentAt: new Date("2026-09-06") },
      { name: "Zoe Zenith", address: "zoe@example.test", sentAt: new Date("2026-09-07") },
    ]);

    const ctx = await readUserContext(userId);

    assert.deepEqual(
      ctx.people.map((person) => person.address),
      ["zoe@example.test", "mallory@example.test", "aaron@example.test"],
    );
  });

  test("guarantees a focused address past the recent mail cap", async () => {
    const userId = await seedUser();

    const fillers = Array.from({ length: 20 }, (_, i) => ({
      name: `Filler ${i}`,
      address: `filler-${i}@example.test`,
      sentAt: new Date("2026-09-06"),
    }));

    await seedSentMail(userId, [
      ...fillers,
      { name: "Subject Person", address: "subject@example.test", sentAt: new Date("2026-09-05") },
    ]);

    const addresses = (ctx: Awaited<ReturnType<typeof readUserContext>>): string[] =>
      ctx.people.map((person) => person.address);

    const plain = await readUserContext(userId);
    // ADR-0127 decision 7 caps the default people section at 20 addresses.
    assert.equal(plain.people.length, 20);
    assert.equal(addresses(plain).includes("subject@example.test"), false);

    const byEmail = await readUserContext(userId, { subjectEmail: "Subject@Example.test" });
    assert.deepEqual(addresses(byEmail), ["subject@example.test"]);

    const byQuery = await readUserContext(userId, { query: "subject person" });
    assert.deepEqual(addresses(byQuery), ["subject@example.test"]);
  });

  test("what the user stands behind survives a flood of proposals (issue #329)", async () => {
    const userId = await seedUser();

    // Newer proposals fill the cap of 30.
    const noise: SeedFact[] = Array.from({ length: 30 }, (_, i) => ({
      key: `txn_field_${String(i).padStart(2, "0")}`,
      value: `noise-${i}`,
      confidence: 1.0,
      ageMinutes: i + 1,
      status: "proposed",
    }));

    await seedFacts(userId, [
      ...noise,
      { key: "employer", value: "Oliv AI", confidence: 1.0, ageMinutes: 10_000, author: "agent" },
    ]);
    await seedUserNote(userId, ["Works at Oliv AI."]);

    const { facts } = await readUserContext(userId);
    assert.deepEqual(facts[0], { about: null, text: "Works at Oliv AI." });
    assert.equal(facts.length, 30);
    // The confirmed claim is not in the list a second time. The rest wait for the user.
    assert.ok(facts.slice(1).every(({ label }) => label === UNCONFIRMED_CLAIM_LABEL));
  });

  test("a correction survives a flood of older statements of the user (issue #329)", async () => {
    const userId = await seedUser();

    // The statements of the user alone are more than the cap of 30.
    const { noteId, statements } = await seedUserNote(userId, [
      "Works at AirBills.",
      ...Array.from({ length: 40 }, (_, i) => `noise-${i}`),
    ]);

    const [employer] = statements;
    assert.ok(employer);
    await db().transaction((tx) =>
      editNoteStatement(tx, {
        userId,
        noteId,
        statementId: employer.id,
        newStatementId: newStatementId(),
        text: "Works at Oliv AI.",
      }),
    );

    const { facts } = await readUserContext(userId);
    // The newest comes first, and the oldest ones leave.
    assert.deepEqual(
      facts.map(({ text }) => text),
      ["Works at Oliv AI.", ...Array.from({ length: 29 }, (_, i) => `noise-${39 - i}`)],
    );
    assert.ok(facts.every(({ label }) => label === undefined));
  });

  test("surfaces identity in profile even when facts are omitted (issue #329)", async () => {
    const userId = await seedUser();
    await seedFacts(userId, [
      {
        key: "employer",
        value: "Oliv AI",
        confidence: 1.0,
        ageMinutes: 10,
        author: "user",
      },
      {
        key: "work_summary",
        value: "building Alfred",
        confidence: 1.0,
        ageMinutes: 9,
        author: "user",
      },
    ]);
    await settings({ userId }).set(BACKGROUND_SETTING_KEY, "Yash works on Alfred at Oliv AI");

    const ctx = await readUserContext(userId, { include: ["profile", "integrations"] });

    assert.equal(ctx.facts.length, 0, "facts section stays omitted when not requested");
    // Storage keys `employer`/`work_summary` map to DTO fields `currentCompany`/`currentWork`.
    assert.equal(ctx.profile.currentCompany, "Oliv AI");
    assert.equal(ctx.profile.currentWork, "building Alfred");
    assert.equal(ctx.profile.bioSummary, "Yash works on Alfred at Oliv AI");
  });

  test("profile identity prefers trusted user facts over newer document noise", async () => {
    const userId = await seedUser();
    await seedFacts(userId, [
      {
        key: "employer",
        value: "AirBills",
        confidence: 1.0,
        ageMinutes: 1,
        author: "agent",
      },
      {
        key: "job_title",
        value: { title: "not a string" },
        confidence: 1.0,
        ageMinutes: 1,
        author: "user",
      },
      {
        key: "job_title",
        value: "Software Engineer",
        confidence: 0.95,
        ageMinutes: 20,
        author: "user",
      },
      {
        key: "employer",
        value: "Oliv AI",
        confidence: 1.0,
        ageMinutes: 10_000,
        author: "user",
      },
    ]);

    const ctx = await readUserContext(userId);

    assert.equal(ctx.profile.currentCompany, "Oliv AI");
    assert.equal(ctx.profile.currentRole, "Software Engineer");
    assert.deepEqual(
      ctx.profile.identityFacts.map((fact) => fact.key),
      ["employer", "job_title"],
    );
  });

  test("the place comes from Settings, and never from a claim", async () => {
    const userId = await seedUser();
    await seedFacts(userId, [
      { key: "location", value: "Wrong City", confidence: 1.0, ageMinutes: 1, author: "user" },
    ]);

    const place = async () =>
      (await readUserContext(userId, { include: ["profile"] })).profile.currentLocation;

    assert.equal(await place(), null);
    await settings({ userId }).set(PLACE_SETTING_KEY, {
      lat: 12.97,
      lng: 77.59,
      label: "Bengaluru",
    });
    assert.equal(await place(), "Bengaluru");
  });

  test("a statement that starts later never reads as a present fact", async () => {
    const userId = await seedUser();
    const trueFrom = "2140-05-02T12:00:00.000Z";
    const { noteId, statements } = await seedUserNote(userId, ["Manager: Ana.", "Pet: zebrafish."]);
    await db()
      .update(notes)
      .set({ statements: statements.map((one, i) => (i === 0 ? { ...one, trueFrom } : one)) })
      .where(eq(notes.noteId, noteId));
    await seedFacts(userId, [
      { key: "employer", value: "Newco", confidence: 1, ageMinutes: 1, author: "user" },
    ]);
    await db()
      .update(userFacts)
      .set({ validFrom: new Date(trueFrom) })
      .where(eq(userFacts.userId, userId));

    const { facts, profile } = await readUserContext(userId);
    const [pet, manager] = facts;
    assert.equal(facts.length, 2);
    assert.deepEqual(pet, { about: null, text: "Pet: zebrafish." });
    assert.equal(manager?.text, "Manager: Ana.");
    assert.equal(manager.notTrueYet, true);
    assert.match(manager.trueFrom ?? "", /^2140-05-02 /);
    assert.equal(profile.currentCompany, null);

    const lines = await readConfirmedLines(userId, 10);
    assert.equal(lines[0], "Pet: zebrafish.");
    assert.match(lines[1] ?? "", /^Manager: Ana\. \(not true yet, starts .*2140\)$/);
  });

  test("each part of a stated place must match, and a miss is named", async (t) => {
    const userId = await seedUser();
    const inUsa = { country: "United States", country_code: "US" };

    // Open-Meteo puts the largest city first.
    const results = [
      { name: "Springfield", latitude: 37.2, longitude: -93.3, admin1: "Missouri", ...inUsa },
      { name: "Springfield", latitude: 39.8, longitude: -89.6, admin1: "Illinois", ...inUsa },
    ];

    // This suite reads a place by its name here only, and no other request goes out.
    t.mock.method(globalThis, "fetch", (input: URL) => {
      assert.equal(input.hostname, "geocoding-api.open-meteo.com");

      return Promise.resolve(Response.json({ results }));
    });

    const placeOf = async (words: string) => {
      const userSettings = settings({ userId });
      await userSettings.set(PLACE_SETTING_KEY, words);

      return readUserLocation({
        userId,
        settings: userSettings,
        timezone: ianaTimezoneSchema.parse("Asia/Kolkata"),
      });
    };

    for (const words of ["Springfield, Illinois, United States", "Springfield, Illinois, USA"]) {
      const found = await placeOf(words);
      assert.ok(found.basis === "preference");
      assert.equal(found.place.area?.region, "Illinois");
    }

    const country = await placeOf("Springfield, United States");
    assert.ok(country.basis === "preference");
    assert.equal(country.place.area?.region, "Missouri");

    // No candidate has both parts, so the default wins, and the reader names the stated place.
    const missed = await placeOf("Springfield, Ohio, United States");
    assert.ok(missed.basis === "timezone_default");
    assert.equal(missed.unplaced, "Springfield, Ohio, United States");
  });

  test("recent_memory excludes operational extraction_run telemetry (#1052)", async () => {
    const userId = await seedUser();
    await seedMemoryChunks(userId, [
      {
        kind: "extraction_run",
        content: "Memory-extraction run run_x: processed 20 document(s); proposed 0 fact(s).",
      },
      { kind: "thread_summary", content: "The user prefers dark mode." },
    ]);

    const ctx = await readUserContext(userId, { include: ["recent_memory"] });

    assert.deepEqual(
      ctx.recentMemory.map((chunk) => chunk.kind),
      ["thread_summary"],
      "recent_memory must not surface operational extraction_run telemetry",
    );
  });
});
