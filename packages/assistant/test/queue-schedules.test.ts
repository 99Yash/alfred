import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { closeRedis } from "@alfred/db/redis";

import { defineQueue, deleteRetiredQueue, signal } from "@alfred/assistant/queue-jobs";
import { dbBackedSkip } from "./support/db-backed";

/** BullMQ keeps a schedule in Redis after its code is gone, and it fires until something removes it. */
const SKIP = dbBackedSkip("database+redis");

const SERVER_ENV_FIXTURES = {
  BETTER_AUTH_SECRET: "test better auth secret with length",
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
} satisfies Record<string, string>;

const HOUR_MS = 60 * 60 * 1000;

/** A cron pattern, so a new schedule has only its next job, which is delayed. */
const DAILY = { pattern: "0 3 * * *" };

const PENDING = ["waiting", "delayed", "prioritized", "paused"] as const;

/** The queue as the previous version declares it: two kinds, each with a schedule. */
function previousQueue(name: string, run: () => Promise<void> = async () => undefined) {
  const handle = defineQueue({ name, jobs: { kept: signal(), gone: signal() }, defaults: {} });

  const worker = handle.consume({
    label: "test",
    handlers: { kept: run, gone: run },
    schedules: [
      { kind: "kept", repeat: DAILY },
      { kind: "gone", repeat: DAILY },
    ],
  });

  assert.ok(worker.repeatable);

  return { handle, worker, repeatable: worker.repeatable };
}

describe("the schedules of a queue in Redis (Redis-backed)", { skip: SKIP }, () => {
  const names: string[] = [];

  function queueName(): string {
    const name = `test-queue-schedules-${randomUUID()}`;
    names.push(name);

    return name;
  }

  before(() => {
    for (const [key, value] of Object.entries(SERVER_ENV_FIXTURES)) process.env[key] ??= value;
  });

  after(async () => {
    for (const name of names) await deleteRetiredQueue(name);
    await closeRedis();
  });

  test("schedule() removes a schedule that the queue does not declare", async () => {
    const name = queueName();
    const previous = previousQueue(name);
    await previous.repeatable.schedule();

    const handle = defineQueue({ name, jobs: { kept: signal() }, defaults: {} });

    const { repeatable } = handle.consume({
      label: "test",
      handlers: { kept: async () => undefined },
      schedules: [{ kind: "kept", repeat: DAILY }],
    });

    assert.ok(repeatable);
    await repeatable.schedule();

    // The removal of a schedule also removes its next job.
    const jobs = await handle.inspect().getJobs([...PENDING]);
    assert.deepEqual(
      jobs.map((job) => job.name),
      ["kept"],
    );
    assert.equal(await repeatable.clear(), 1, "only the declared schedule stays in Redis");
    await previous.handle.close();
    await handle.close();
  });

  test("deleteRetiredQueue removes the schedules and the jobs, also an active job", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    // The previous server holds this job during a deploy.
    const { handle, worker, repeatable } = previousQueue(queueName(), async () => {
      started.resolve();
      await release.promise;
    });

    await handle.add("gone");
    await worker.start();

    try {
      await started.promise;
      await handle.add("gone");
      await handle.add("gone", {}, { delay: HOUR_MS });
      await repeatable.schedule();

      const before = await handle.inspect().getJobCounts();
      assert.equal(before["active"], 1);

      await deleteRetiredQueue(handle.name);

      const counts = await handle.inspect().getJobCounts();
      assert.deepEqual(
        Object.entries(counts).filter(([, count]) => count > 0),
        [],
      );
      assert.equal(await repeatable.clear(), 0, "no schedule can stay in Redis");
    } finally {
      release.resolve();
      await worker.stop();
      await handle.close();
    }
  });
});
