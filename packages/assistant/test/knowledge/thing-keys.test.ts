import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import {
  memoryPageEdit,
  newStatementId,
  parseIanaTimezone,
  TOOL_INPUT_SCHEMAS,
  type GetThingResult,
} from "@alfred/contracts";
import {
  declaredRegistrableDomain,
  thingKey,
  thingKeyColumns,
  type ThingKeyInput,
} from "@alfred/contracts/thing-key";
import { toolExecuteContext } from "@alfred/assistant/tool-runtime/context";
import { historyReaders, type HistoryReads } from "@alfred/assistant/tool-runtime/history-reads";
import { closeConnections, db } from "@alfred/db";
import { integrationObjectKeys, integrationObjects, notes, user } from "@alfred/db/schemas";
import { inArray } from "drizzle-orm";

import { getThing, listThings, matchThings } from "../../src/knowledge/thing-reads";
import { thingTools } from "../../src/tool-runtime/internal/tools/things";
import { dbBackedSkip } from "../support/db-backed";
import { asTestDouble } from "../support/test-double";

/** DB-backed: what a key proves about a thing (docs/theory/run-surface.md section 6, "As built"). */
const SKIP = dbBackedSkip("database");

const GITHUB = declaredRegistrableDomain("github.com");

const VERCEL = declaredRegistrableDomain("vercel.com");

const SHARED_HEAD = "a1".repeat(20);

const OLD_HEAD = "b2".repeat(20);

const OTHER_USERS_HEAD = "c3".repeat(20);

const CONTEXT = toolExecuteContext({
  runId: "run_1",
  scratchpadRunId: "run_1",
  stepId: "step_1",
  toolCallId: "call_1",
  userId: "user_1",
  timezone: parseIanaTimezone("UTC"),
  caller: "boss",
  runContext: { caller: "boss", interaction: "background" },
  activeTools: [],
});

const day = (date: number) => new Date(Date.UTC(2026, 11, date));

describe("the keys of things", { skip: SKIP }, () => {
  const userId = `test-thing-keys-${randomUUID()}`;
  const otherId = `${userId}-other`;

  interface SeededRow {
    thing: ThingKeyInput;
    kind: string;
    repo: string;
    at: Date | null;
    externalId?: string;
    provider?: "github" | "vercel";
    source?: "github" | "vercel";
    headSha?: string;
    title?: string;
    url?: string;
    attributes?: Record<string, string | number>;
    /** The heads in the key table. The last pull request takes a shared one, as in the store. */
    heads?: string[];
    owner?: string;
  }

  async function seedRow(row: SeededRow): Promise<void> {
    const owner = row.owner ?? userId;
    const provider = row.provider ?? "github";

    const [stored] = await db()
      .insert(integrationObjects)
      .values({
        userId: owner,
        provider,
        source: row.source ?? provider,
        ...thingKeyColumns(thingKey(row.thing)),
        kind: row.kind,
        externalId: row.externalId ?? randomUUID(),
        stateCategory: "active",
        repo: row.repo,
        stateDeliveredAt: row.at,
        title: row.title,
        url: row.url,
        attributes: { ...row.attributes, ...(row.headSha ? { head_sha: row.headSha } : {}) },
      })
      .returning({ id: integrationObjects.id });

    assert.ok(stored);

    for (const keyValue of row.heads ?? []) {
      await db()
        .insert(integrationObjectKeys)
        .values({ userId: owner, objectId: stored.id, provider, keyKind: "head_sha", keyValue })
        .onConflictDoUpdate({
          target: [
            integrationObjectKeys.userId,
            integrationObjectKeys.provider,
            integrationObjectKeys.keyKind,
            integrationObjectKeys.keyValue,
          ],
          set: { objectId: stored.id },
        });
    }
  }

  const seedPull = (repo: string, number: number, row: Partial<SeededRow> = {}) =>
    seedRow({
      thing: { url: `https://github.com/${repo}/pull/${number}` },
      kind: "pull_request",
      repo,
      at: day(number),
      ...row,
      attributes: { number, ...row.attributes },
    });

  const seedCiTarget = (branch: string) =>
    seedRow({
      thing: { domain: GITHUB, scope: { repository: "acme/web" }, id: [branch] },
      kind: "ci_target",
      repo: "acme/web",
      at: day(1),
    });

  const seedDeployment = (project: string, row: Partial<SeededRow> = {}) =>
    seedRow({
      thing: { domain: VERCEL, scope: { project }, id: ["main", "production"] },
      kind: "deployment_target",
      provider: "vercel",
      repo: "acme/site",
      externalId: "acme/site#main#production",
      at: day(2),
      ...row,
    });

  before(async () => {
    await db()
      .insert(user)
      .values(
        [userId, otherId].map((id) => ({ id, name: "Test User", email: `${id}@example.test` })),
      );

    // Five other repositories with the short name `web`, each one newer than `acme/web`.
    await seedPull("acme/web", 1);

    for (const [index, owner] of ["b", "c", "d", "e", "f"].entries()) {
      await seedPull(`${owner}/web`, index + 2);
    }

    await seedCiTarget("release");
    await seedCiTarget("main");
    await seedPull("acme/web", 31, { title: "fix" });
    await seedPull("acme/web", 32, { title: "fix(tools): name the tool" });
    await seedCiTarget("feat/search");
    await seedPull("acme/web", 21, {
      title: "Search the archive",
      attributes: { head_ref: "feat/search" },
    });

    await seedPull("acme/api", 11, { headSha: SHARED_HEAD, heads: [OLD_HEAD, SHARED_HEAD] });
    await seedPull("acme/api", 12, { headSha: SHARED_HEAD, heads: [OLD_HEAD, SHARED_HEAD] });
    await seedPull("acme/api", 13, { at: null });
    await seedPull("acme/api", 14, { owner: otherId, heads: [OTHER_USERS_HEAD] });

    // GitHub relays the newest fact of a deployment that Vercel owns.
    await seedDeployment("prj_Relayed", { source: "github", externalId: "acme/relayed#main#p" });

    for (let index = 0; index < 11; index += 1) await seedDeployment(`prj_${index}`);

    await seedDeployment("prj_named", {
      externalId: "acme/shop#main#production",
      repo: "acme/shop",
      title: "storefront",
      url: "https://storefront-acme.vercel.app",
    });

    await db()
      .insert(notes)
      .values({
        userId,
        noteId: `note_${randomUUID()}`,
        version: 1,
        subject: "thing",
        title: "Sam",
        names: [],
        thingKeys: [{ domain: null, key: "words:Sam" }],
        thingKind: "other: artist/writer: 50%",
        statements: [
          {
            id: newStatementId(),
            text: "Sam paints.",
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

  const refsOf = (result: GetThingResult): string[] => {
    if (result.status === "found") return [result.thing.ref];

    return result.status === "ambiguous" ? result.candidates.map(({ ref }) => ref) : [];
  };

  /** The evidence that the host saves for `alfred.things.get`, with the real reader. */
  async function evidenceOf(ref: string) {
    const uninstall = historyReaders.install(asTestDouble<HistoryReads>({ getThing }));

    try {
      const binding = thingTools.find(({ name }) => name === "alfred.things.get")?.bind({ ref });
      assert.ok(binding?.success);
      const { evidence } = (await binding.call.execute({ ...CONTEXT, userId })).effects;
      assert.ok(evidence);

      return evidence;
    } finally {
      uninstall();
    }
  }

  test("the full name of a repository comes before newer ones with the same short name", async () => {
    for (const query of ["acme/web", "is acme/web green?"]) {
      const { items } = await matchThings(userId, query);

      assert.equal(items[0]?.thing.ref, "github:repository:acme/web", query);
    }
  });

  /** The candidates of a query, as `match ref`. */
  const matched = async (query: string): Promise<string[]> => {
    const { items } = await matchThings(userId, query);

    return items.map(({ match, thing }) => `${match} ${thing.ref}`);
  };

  test("a reference of any kind gives its thing", async () => {
    const pull = "key github:pull_request:acme/web#21";
    const deployment = "key vercel:deployment_target:prj_named#main#production";

    for (const query of [
      "is #21 merged?",
      "what about PR 21",
      "see pull request #21.",
      "web#21",
      "(acme/web#21)",
      "https://github.com/acme/web/pull/21/files",
    ]) {
      assert.deepEqual(await matched(query), [pull], query);
    }

    assert.deepEqual(await matched("why did storefront-acme.vercel.app fail?"), [deployment]);
    assert.deepEqual(await matched("is storefront up"), [deployment.replace("key", "exact")]);
    assert.deepEqual((await matched("is feat/search green")).toSorted(), [
      "key github:ci_target:acme/web#feat/search",
      pull,
    ]);
  });

  test("a word that is not a reference brings no row", async () => {
    for (const query of ["is main green?", "I have 21 open todos", "what is new in 2026"]) {
      assert.deepEqual(await matched(query), [], query);
    }
  });

  test("the strongest match uses a word, so a full name does not bring its near names", async () => {
    assert.deepEqual(await matched("is acme/web green?"), ["key github:repository:acme/web"]);
    assert.deepEqual(await matched("is acme/web#1 green?"), ["key github:pull_request:acme/web#1"]);
  });

  test("a near spelling corrects a name, and not a common word of a title", async () => {
    assert.deepEqual(await matched("is storefrnt up"), [
      "similar vercel:deployment_target:prj_named#main#production",
    ]);
    assert.deepEqual(await matched("I fixed the tool that names the file"), []);
  });

  test("a number follows the repository that the query names, and a full reference does not", async () => {
    assert.deepEqual(
      (await matched("the acme/api PR 12")).filter((line) => line.includes("pull_request")),
      ["key github:pull_request:acme/api#12"],
    );
    assert.deepEqual((await matched("compare acme/api and b/web#2")).toSorted(), [
      "key github:pull_request:b/web#2",
      "key github:repository:acme/api",
    ]);
  });

  test("a short sha gives each pull request with that head, and the gap of a commit", async () => {
    const { items, gaps } = await matchThings(userId, `did ${SHARED_HEAD.slice(0, 8)} ship`);

    assert.deepEqual(items.map(({ thing }) => thing.ref).toSorted(), [
      "github:pull_request:acme/api#11",
      "github:pull_request:acme/api#12",
    ]);
    assert.match(gaps?.join() ?? "", /GitHub/);
  });

  test("a branch keeps its case, and a repository does not", async () => {
    const opened = await getThing(userId, "github:ci_target:Acme/Web#release");

    assert.deepEqual(refsOf(opened), ["github:ci_target:acme/web#release"]);
    assert.deepEqual(await getThing(userId, "github:ci_target:acme/web#Release"), {
      status: "not_found",
    });
  });

  test("each pull request with the same current head is a candidate", async () => {
    const opened = await getThing(userId, SHARED_HEAD);

    assert.equal(opened.status, "ambiguous");
    assert.equal(opened.total, 2);
    assert.deepEqual(refsOf(opened), [
      "github:pull_request:acme/api#12",
      "github:pull_request:acme/api#11",
    ]);
  });

  test("a commit sends the run to GitHub, because the store has one pull request for an old head", async () => {
    const opened = await getThing(userId, OLD_HEAD);

    assert.deepEqual(refsOf(opened), ["github:pull_request:acme/api#12"]);
    assert.match(opened.gaps?.join() ?? "", /GitHub/);

    // The host reports the gap also when the script gives only the value.
    for (const sha of [OLD_HEAD, SHARED_HEAD, OTHER_USERS_HEAD]) {
      const { coverage } = await evidenceOf(sha);

      assert.deepEqual(coverage?.gaps, opened.gaps, sha);
    }

    assert.equal((await getThing(userId, "acme/api#12")).gaps, undefined);
  });

  test("a key of another user opens nothing", async () => {
    const opened = await getThing(userId, OTHER_USERS_HEAD);

    assert.equal(opened.status, "not_found");
  });

  test("the domain of the key owns a thing, also when a different source gave the newest fact", async () => {
    const opened = await getThing(userId, "vercel:deployment_target:prj_Relayed#main#production");

    assert.equal(opened.status, "found");
    assert.ok(opened.thing.owner === "provider");
    assert.equal(opened.thing.source, "vercel");
    assert.equal(opened.thing.factSource, "github");
    assert.equal((await listThings(userId, { source: "vercel", limit: 1 })).total, 13);
  });

  test("a shared key gives ten candidates and counts all of them", async () => {
    const opened = await getThing(userId, "acme/site#main#production");

    assert.equal(opened.status, "ambiguous");
    assert.equal(opened.candidates.length, 10);
    assert.equal(opened.total, 11);
  });

  test("a kind with a colon and a percent sign makes a ref that opens the Note", async () => {
    const byWords = await getThing(userId, "sam");

    assert.equal(byWords.status, "found");
    assert.equal(byWords.thing.kind, "other: artist/writer: 50%");
    assert.deepEqual(await getThing(userId, byWords.thing.ref), byWords);

    // The read gives the header of the Note, and no statement of it.
    const { refs } = await evidenceOf("sam");

    assert.deepEqual(
      refs.map((ref) => ref.kind === "record" && [ref.store, ref.depth]),
      [["notes", "hit"]],
    );
  });

  test("the pages of a list have each thing one time, in one order", async () => {
    const whole = await listThings(userId, { limit: 100 });

    assert.equal(whole.items.length, whole.total);
    assert.equal(whole.next, null);

    for (const limit of [1, 3]) {
      const refs: string[] = [];
      let cursor: string | undefined;

      do {
        const page = await listThings(userId, { limit, cursor });
        refs.push(...page.items.map(({ ref }) => ref));
        cursor = page.next ?? undefined;
      } while (cursor);

      assert.deepEqual(
        refs,
        whole.items.map(({ ref }) => ref),
        `limit ${limit}`,
      );
    }
  });

  test("each key that a thing states opens it, or has it as a candidate", async () => {
    const { items } = await listThings(userId, { limit: 100 });

    for (const { ref } of items) {
      const opened = await getThing(userId, ref);
      assert.equal(opened.status, "found", ref);

      for (const { key } of opened.keys) {
        const again = await getThing(userId, key);

        // The candidates stop at ten, so a key with more things can leave this one out.
        if (again.status === "ambiguous" && again.total > again.candidates.length) continue;

        assert.ok(refsOf(again).includes(ref), `${key} does not give ${ref}`);
      }
    }
  });

  test("a list refuses a filter that it does not apply", () => {
    const input = TOOL_INPUT_SCHEMAS["alfred.things.list"];

    assert.equal(input.safeParse({ open: true }).success, false);
    assert.equal(input.safeParse({ repository: "https://github.com/acme/web" }).success, false);
  });
});
