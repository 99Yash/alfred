import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import { closeConnections, db } from "@alfred/db";
import { user } from "@alfred/db/schemas";
import { gmailEmailMessagePayloadSchema, USER_MODEL_PROJECTION_NAME } from "@alfred/contracts";
import { inArray } from "drizzle-orm";
import { appendObservationFamilyMember, userModelReader } from "@alfred/assistant/knowledge";
import { projectGmailKindProfiles } from "../../src/knowledge/gmail-kind-fold";
import {
  activateProjectionVersion,
  completeProjectionRun,
  startProjectionRun,
} from "../../src/knowledge/projection";
import { dbBackedSkip } from "../support/db-backed";
import { resolveSenderKind } from "../../src/triage/sender-kind";

/**
 * Activation gates for the Gmail kind projection, run through the real
 * fold, activate, reader, and `resolveSenderKind` chain.
 * Gate numbers follow `docs/plans/archive/user-model-p1-gmail-shadow.md`.
 * Gate 9 (refuse a non-`completed` run) lives in `test/contracts/user-model-writers.test.ts`.
 */

const ID_PREFIX = "test-gmail-kind-gates-";

const OCCURRED_AT = new Date("2026-06-30T08:00:00.000Z");

const TEST_ENTITY_ID_SECRET = "stable namespace secret for tests";

const SELF_EMAIL = "yash@example.com";

const createdUserIds: string[] = [];

const SERVER_ENV_FIXTURES = {
  REDIS_URL: "redis://localhost:6379",
  BETTER_AUTH_SECRET: "test better auth secret with length",
  // `serverEnv()` needs a 32-byte credential KEK in every environment.
  OAUTH_CREDENTIAL_KEK: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY",
  BETTER_AUTH_URL: "http://localhost:3001",
  ALFRED_ALLOWED_EMAIL: "test@example.com",
  RESEND_API_KEY: "test-resend",
  RESEND_FROM_EMAIL: "Alfred <noreply@example.com>",
  CLOUDFLARE_AI_GATEWAY_TOKEN: "test-cf-token",
  CLOUDFLARE_ACCOUNT_ID: "test-cf-account",
  CLOUDFLARE_GATEWAY_ID: "test-cf-gateway",
  GOOGLE_OAUTH_CLIENT_ID: "test-google-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "test-google-secret",
  GOOGLE_OAUTH_REDIRECT_URI: "http://localhost:3001/api/auth/callback/google",
  GITHUB_APP_ID: "1",
  GITHUB_APP_SLUG: "test-app",
  GITHUB_APP_CLIENT_ID: "test-github-client",
  GITHUB_APP_CLIENT_SECRET: "test-github-secret",
  GITHUB_APP_PRIVATE_KEY: "test-private-key",
  GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
  GITHUB_APP_REDIRECT_URI: "http://localhost:3001/api/integrations/github/callback",
  ENTITY_ID_NAMESPACE: TEST_ENTITY_ID_SECRET,
} satisfies Record<string, string>;

const SKIP_DB = dbBackedSkip("database");

describe("Gmail kind projection activation gates (DB-backed)", { skip: SKIP_DB }, () => {
  after(async () => {
    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeConnections();
  });

  test("folds deterministically, activates, and demotes only confident list/service senders", async () => {
    seedServerEnvForStableIds();
    const userId = await seedUser();

    // Gate 4: a List-Id header gives a confident group.
    await appendGmailObservation({
      userId,
      messageId: "msg_list",
      from: "engineering@oliv.ai",
      fromName: "Engineering",
      listId: "Engineering <engineering.oliv.ai>",
      subject: "Weekly eng digest",
    });
    // Gate 5: noreply on a service domain gives a confident service.
    await appendGmailObservation({
      userId,
      messageId: "msg_service",
      from: "noreply@github.com",
      fromName: "GitHub",
      subject: "[alfred] PR opened",
    });
    // A header-less group alias is a weak guess; it must not demote.
    await appendGmailObservation({
      userId,
      messageId: "msg_weak_group",
      from: "team@startup.example",
      fromName: "Team",
      subject: "Standup notes",
    });
    // Gate 6: a plain mailbox is a person.
    await appendGmailObservation({
      userId,
      messageId: "msg_person",
      from: "alice@example.com",
      fromName: "Alice Example",
      subject: "Project update",
    });

    // --- Gate 1: replay under a fresh version gives the same checksum.
    const first = await foldOnce(userId, 1);
    const second = await foldOnce(userId, 2);
    assert.equal(first.checksum, second.checksum, "replay checksum diverged");
    assert.equal(first.profileCount, second.profileCount);
    assert.match(first.checksum, /^sha256:[a-f0-9]{64}$/);
    // Self, a `to` participant, is not a profile.
    assert.equal(first.profileCount, 4);

    await activateProjectionVersion(
      {
        userId,
        projectionName: USER_MODEL_PROJECTION_NAME,
        runId: second.runId,
      },
      "own",
    );

    // --- Gate 10: the reader returns the activated rows.
    const reader = userModelReader(userId);

    const group = await reader.getProfileByIdentity({
      kind: "email",
      value: "engineering@oliv.ai",
    });

    assert.equal(group?.kind, "group");

    const service = await reader.getProfileByIdentity({
      kind: "email",
      value: "noreply@github.com",
    });

    assert.equal(service?.kind, "service");

    const weakGroup = await reader.getProfileByIdentity({
      kind: "email",
      value: "team@startup.example",
    });

    assert.equal(weakGroup?.kind, "unknown");
    const person = await reader.getProfileByIdentity({ kind: "email", value: "alice@example.com" });
    assert.equal(person?.kind, "person");
    // Gate 6: self address never lands as a scored profile.
    const self = await reader.getProfileByIdentity({ kind: "email", value: SELF_EMAIL });
    assert.equal(self, null);

    // --- Only a confident group or service demotes.
    const groupSignal = await resolveSenderKind(userId, "engineering@oliv.ai");
    assert.equal(groupSignal?.kind, "group");
    assert.ok(groupSignal.confidence >= 0.8);

    const serviceSignal = await resolveSenderKind(userId, "noreply@github.com");
    assert.equal(serviceSignal?.kind, "service");

    // Missing confident data never demotes.
    assert.equal(await resolveSenderKind(userId, "team@startup.example"), null);
    assert.equal(await resolveSenderKind(userId, "alice@example.com"), null);
  });
});

async function foldOnce(
  userId: string,
  projectionVersion: number,
): Promise<{ runId: string; checksum: string; profileCount: number }> {
  const { run } = await startProjectionRun(
    {
      userId,
      projectionName: USER_MODEL_PROJECTION_NAME,
      projectionVersion,
    },
    "own",
  );

  const projected = await projectGmailKindProfiles(
    {
      userId,
      projectionRunId: run.id,
      projectionVersion,
      computedAt: OCCURRED_AT,
      excludeEmailValues: [SELF_EMAIL],
    },
    "own",
  );

  await completeProjectionRun(
    {
      runId: run.id,
      userId,
      checksum: projected.checksum,
      rowCounts: { entity_profiles: projected.profileCount },
      completedAt: OCCURRED_AT,
    },
    "own",
  );

  return { runId: run.id, checksum: projected.checksum, profileCount: projected.profileCount };
}

function seedServerEnvForStableIds(): void {
  for (const [key, value] of Object.entries(SERVER_ENV_FIXTURES)) {
    process.env[key] ??= value;
  }
}

async function seedUser(): Promise<string> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Test User", email: `${userId}@example.test` });

  return userId;
}

async function appendGmailObservation(args: {
  readonly userId: string;
  readonly messageId: string;
  readonly from: string;
  readonly fromName: string;
  readonly listId?: string;
  readonly subject: string;
}): Promise<void> {
  const payload = gmailEmailMessagePayloadSchema.parse({
    provider: "gmail",
    documentId: `doc_${args.messageId}`,
    messageId: args.messageId,
    threadId: `thread_${args.messageId}`,
    accountId: "acct_test",
    isSent: false,
    subject: args.subject,
    subjectHash: `sha256:${args.messageId}`,
    headers: {
      messageId: `<${args.messageId}@example.com>`,
      inReplyTo: null,
      references: [],
      listId: args.listId ?? null,
      listUnsubscribe: null,
      replyTo: null,
      deliveredTo: null,
      autoSubmitted: null,
      precedence: null,
    },
  });

  await appendObservationFamilyMember({
    userId: args.userId,
    source: "gmail",
    kind: "email_message",
    occurredAt: OCCURRED_AT,
    familyKey: `gmail:message:acct_test:${args.messageId}`,
    evidenceHash: `sha256:${args.messageId}`,
    subjectIdentity: { kind: "email", value: args.from },
    objectIdentity: null,
    participants: {
      items: [
        { identity: { kind: "email", value: args.from }, role: "from", displayName: args.fromName },
        { identity: { kind: "email", value: SELF_EMAIL }, role: "to", displayName: "Yash" },
      ],
      recipientCount: 1,
      ...(args.listId ? { listId: args.listId } : {}),
    },
    payload,
    schemaVersion: 1,
    reducerVersion: 1,
  });
}
