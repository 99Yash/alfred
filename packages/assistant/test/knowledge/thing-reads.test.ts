import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { memoryPageEdit, newStatementId, type StateCategory } from "@alfred/contracts";
import { thingKey, thingKeyColumns } from "@alfred/contracts/thing-key";
import { closeConnections, db } from "@alfred/db";
import { integrationObjects, notes, user } from "@alfred/db/schemas";
import { inArray } from "drizzle-orm";

import { getThing, listThings, matchThings, thingKinds } from "../../src/knowledge/thing-reads";
import { dbBackedSkip } from "../support/db-backed";

/** DB-backed: the readers of things (docs/theory/run-surface.md section 6). */
const SKIP = dbBackedSkip("database");

const day = (date: number) => new Date(Date.UTC(2026, 11, date));

describe("the readers of things", { skip: SKIP }, () => {
  const userId = `test-things-${randomUUID()}`;
  const otherId = `${userId}-other`;

  interface PullRequest {
    repo: string;
    number: number;
    title: string;
    at: Date | null;
    state?: StateCategory;
    owner?: string;
  }

  async function seedPullRequest(pull: PullRequest): Promise<void> {
    const url = `https://github.com/${pull.repo}/pull/${pull.number}`;
    await db()
      .insert(integrationObjects)
      .values({
        userId: pull.owner ?? userId,
        provider: "github",
        ...thingKeyColumns(thingKey({ url })),
        source: "github",
        kind: "pull_request",
        externalId: `${pull.owner ?? userId}-${pull.repo}-${pull.number}`,
        stateCategory: pull.state ?? "active",
        title: pull.title,
        url,
        repo: pull.repo,
        stateDeliveredAt: pull.at,
      });
  }

  before(async () => {
    await db()
      .insert(user)
      .values(
        [userId, otherId].map((id) => ({ id, name: "Test User", email: `${id}@example.test` })),
      );

    await seedPullRequest({ repo: "Acme/alfred", number: 1, title: "Fix the inbox", at: day(1) });
    await seedPullRequest({
      repo: "acme/alfred",
      number: 2,
      title: "Add a calendar",
      at: day(9),
      state: "resolved",
    });

    // More than one match can show. The one with no time is not the newest.
    await seedPullRequest({ repo: "acme/web", number: 10, title: "Bump zod", at: null });

    for (const number of [11, 12, 13, 14, 15]) {
      await seedPullRequest({
        repo: "acme/web",
        number,
        title: "Bump zod",
        at: day(number),
      });
    }

    await seedPullRequest({
      repo: "acme/alfred",
      number: 99,
      title: "Another user",
      at: day(20),
      owner: otherId,
    });

    await db()
      .insert(notes)
      .values({
        userId,
        noteId: `note_${randomUUID()}`,
        version: 1,
        subject: "thing",
        title: "Priya Sharma",
        names: ["my landlord"],
        thingKeys: [{ domain: null, key: "words:my landlord" }],
        thingKind: "person",
        statements: [
          {
            id: newStatementId(),
            text: "Priya is the landlord.",
            mark: "user_said",
            state: { status: "active" },
            citations: [memoryPageEdit("create", day(3).toISOString())],
            trueFrom: null,
            trueUntil: null,
          },
        ],
        producer: { pipeline: "test", runId: null, commit: null, model: null },
      });
  });

  after(async () => {
    await db()
      .delete(user)
      .where(inArray(user.id, [userId, otherId]));
    await closeConnections();
  });

  const matched = async (query: string) => {
    const { items, cut } = await matchThings(userId, query);

    return { items: items.map(({ match, thing }) => `${match} ${thing.ref}`), cut };
  };

  test("the name of a repository gives the repository, not its pull requests", async () => {
    const found = ["exact github:repository:acme/alfred"];

    assert.deepEqual((await matched("What's the update on Alfred?")).items, found);
    assert.deepEqual((await matched("alfrd")).items, ["similar github:repository:acme/alfred"]);
  });

  test("the user's own words give the thing of a Note", async () => {
    const { items } = await matched("did my landlord reply");

    assert.deepEqual(items, ["exact user:person:my landlord"]);
  });

  test("a match gives the newest five of a kind and counts the others", async () => {
    const { items, cut } = await matched("bump zod");

    assert.deepEqual(
      items,
      [15, 14, 13, 12, 11].map((number) => `exact github:pull_request:acme/web#${number}`),
    );
    assert.deepEqual(cut, [{ source: "github", kind: "pull_request", total: 6 }]);
  });

  test("each ref that a list gives opens the same thing", async () => {
    const { items, total } = await listThings(userId, { limit: 100 });

    assert.equal(total, 11, "eight pull requests, two repositories, and one Note");
    assert.equal(items.length, total);

    for (const thing of items) {
      const opened = await getThing(userId, thing.ref);

      assert.equal(opened.status, "found", thing.ref);
      assert.deepEqual(opened.thing, thing);
    }
  });

  test("a list filters on the state and the repository, and it counts what the limit cuts", async () => {
    const done = await listThings(userId, {
      repository: "ACME/Alfred",
      state: "resolved",
      limit: 20,
    });

    assert.deepEqual(
      done.items.map(({ ref }) => ref),
      ["github:pull_request:acme/alfred#2"],
    );

    const web = await listThings(userId, { repository: "acme/web", limit: 1 });

    assert.deepEqual(
      web.items.map(({ ref }) => ref),
      ["github:pull_request:acme/web#15"],
    );
    assert.equal(web.total, 6);
  });

  test("a repository has no state of its own, and it counts what is in it", async () => {
    const opened = await getThing(userId, "https://github.com/Acme/Alfred");

    assert.equal(opened.status, "found");
    assert.equal(opened.thing.ref, "github:repository:acme/alfred");
    assert.ok(opened.thing.owner === "provider");
    assert.equal(opened.thing.state, null);
    assert.equal(opened.thing.happenedAt, day(9).toISOString());
    assert.deepEqual(opened.holds, [
      { source: "github", kind: "pull_request", state: "active", count: 1 },
      { source: "github", kind: "pull_request", state: "resolved", count: 1 },
    ]);
  });

  test("the kinds count the things of this user only", async () => {
    const lines = await thingKinds(userId);

    assert.deepEqual(
      lines.map(({ source, kind, count, named }) => ({ source, kind, count, named })),
      [
        { source: "github", kind: "pull_request", count: 8, named: 8 },
        { source: "github", kind: "repository", count: 2, named: 2 },
        { source: "user", kind: "person", count: 1, named: 1 },
      ],
    );
    assert.deepEqual(await getThing(userId, "acme/alfred#99"), { status: "not_found" });
  });
});
