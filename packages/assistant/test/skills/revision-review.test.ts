import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { closeConnections, db } from "@alfred/db";
import { closeRedis } from "@alfred/db/redis";
import { skillRevisions, skills, user } from "@alfred/db/schemas";
import { eq, inArray } from "drizzle-orm";

import { decideSkillRevision } from "../../src/skills/review";
import { proposeSkillRevision } from "../../src/skills/revisions";
import { dbBackedSkip } from "../support/db-backed";

// ADR-0136 decision 1: a skill body from a model goes live only when the owner accepts it.

const SKIP = dbBackedSkip("database");

const createdUserIds: string[] = [];

/** The user has no seeded workflows, so an accept logs a warning and starts no documentation run. */
async function seedUser(): Promise<string> {
  const userId = `test-skill-review-${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Review Test", email: `${userId}@example.test` });

  return userId;
}

async function seedSkill(): Promise<{ userId: string; skillId: string }> {
  const userId = await seedUser();

  const [skill] = await db()
    .insert(skills)
    .values({ userId, slug: `skill-${randomUUID()}`, name: "Draft name" })
    .returning({ id: skills.id });

  assert.ok(skill);

  return { userId, skillId: skill.id };
}

type Owned = { userId: string; skillId: string };

const learn = (owned: Owned, body: string) =>
  proposeSkillRevision({
    ...owned,
    kind: "distilled",
    body,
    proposedName: "Learned name",
    createdByRunId: `run_${randomUUID()}`,
  });

const document = (owned: Owned, body: string, baseRevisionId: string) =>
  proposeSkillRevision({
    ...owned,
    kind: "documented",
    body,
    baseRevisionId,
    createdByRunId: `run_${randomUUID()}`,
  });

const accept = (owned: Owned, revisionId: string) =>
  decideSkillRevision({ ...owned, revisionId, decision: "accept" });

async function readSkill(skillId: string) {
  const [skill] = await db()
    .select({ live: skills.currentRevisionId, name: skills.name, status: skills.status })
    .from(skills)
    .where(eq(skills.id, skillId));

  return skill;
}

async function readReview(revisionId: string) {
  const [revision] = await db()
    .select({ review: skillRevisions.review })
    .from(skillRevisions)
    .where(eq(skillRevisions.id, revisionId));

  return revision?.review;
}

describe("the owner's review of a skill body (DB-backed)", { skip: SKIP }, () => {
  after(async () => {
    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }
  });

  test("a proposal does not move the live body, and an accept does", async () => {
    const owned = await seedSkill();
    const proposal = await learn(owned, "# v1");

    assert.equal(proposal.review, "pending");
    assert.deepEqual(await readSkill(owned.skillId), {
      live: null,
      name: "Draft name",
      status: "draft",
    });

    assert.deepEqual(await accept(owned, proposal.revisionId), {
      kind: "decided",
      review: "accepted",
    });
    assert.deepEqual(await readSkill(owned.skillId), {
      live: proposal.revisionId,
      name: "Learned name",
      status: "active",
    });
  });

  test("an accept is refused when another body went live after the proposal", async () => {
    const owned = await seedSkill();
    const proposal = await learn(owned, "# v1");

    // An older server, or a later manual edit, moves the pointer without this proposal.
    const [other] = await db()
      .insert(skillRevisions)
      .values({ ...owned, kind: "manual", body: "# other" })
      .returning({ id: skillRevisions.id });

    assert.ok(other);
    await db()
      .update(skills)
      .set({ currentRevisionId: other.id })
      .where(eq(skills.id, owned.skillId));

    assert.deepEqual(await accept(owned, proposal.revisionId), { kind: "stale" });
    assert.equal((await readSkill(owned.skillId))?.live, other.id);
    assert.equal(await readReview(proposal.revisionId), "pending");
  });

  test("a second Learn leaves one pending body", async () => {
    const owned = await seedSkill();
    const first = await learn(owned, "# first");
    const second = await learn(owned, "# second");

    assert.equal(await readReview(first.revisionId), "superseded");
    assert.equal(await readReview(second.revisionId), "pending");
    assert.deepEqual(await accept(owned, first.revisionId), {
      kind: "not_pending",
      review: "superseded",
    });
  });

  test("a documented body does not close a Learn body that waits", async () => {
    const owned = await seedSkill();
    const live = await learn(owned, "# v1");
    await accept(owned, live.revisionId);

    const waiting = await learn(owned, "# v2");
    const documented = await document(owned, "# v1 with detail", live.revisionId);

    assert.equal(documented.review, "superseded");
    assert.equal(await readReview(waiting.revisionId), "pending");
  });

  test("another user cannot decide a proposal", async () => {
    const owned = await seedSkill();
    const proposal = await learn(owned, "# v1");
    const stranger = { userId: await seedUser(), skillId: owned.skillId };

    for (const decision of ["accept", "reject"] as const) {
      assert.deepEqual(
        await decideSkillRevision({ ...stranger, revisionId: proposal.revisionId, decision }),
        { kind: "not_found" },
      );
    }

    assert.equal(await readReview(proposal.revisionId), "pending");
    assert.equal((await readSkill(owned.skillId))?.live, null);
  });
});

after(async () => {
  await closeRedis();
  await closeConnections();
});
