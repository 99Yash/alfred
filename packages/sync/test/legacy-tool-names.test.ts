import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { policySetToolModeArgsSchema } from "../src/mutators/policy";
import { syncedActionPolicySchema } from "../src/schemas";

/** The synced rule of one integration, after the parse. */
function vercelRule(toolOverrides: Record<string, string>) {
  return syncedActionPolicySchema.parse({
    userId: "user_1",
    defaultMode: "gated",
    integrationRules: { vercel: { toolOverrides } },
    approvalNotifyDelayMs: 0,
    rowVersion: 1,
  }).integrationRules.vercel;
}

// A rule saved before the rename keys an override by the old name (run-surface.md decision 16).
describe("a synced rule with an override under an old key", () => {
  test("the old key becomes the current name", () => {
    assert.deepEqual(vercelRule({ "vercel.redeploy": "autonomy" }), {
      toolOverrides: { "integrations.vercel.redeploy": "autonomy" },
    });
  });

  test("the key under the current name wins, whatever the key order", () => {
    const current = { "integrations.vercel.redeploy": "gated" };
    const legacy = { "vercel.redeploy": "autonomy" };

    for (const toolOverrides of [
      { ...current, ...legacy },
      { ...legacy, ...current },
    ]) {
      assert.deepEqual(vercelRule(toolOverrides), {
        toolOverrides: { "integrations.vercel.redeploy": "gated" },
      });
    }
  });

  test("a key that no tool has drops", () => {
    assert.deepEqual(vercelRule({ "system.nope": "gated" }), {});
  });
});

// An old tab on the new server: the tab queued the mutation before the deploy, under the old name.
describe("a queued policy mutation from before the rename", () => {
  test("the old name maps to its path, so the owner's choice is kept", () => {
    assert.deepEqual(
      policySetToolModeArgsSchema.parse({ toolName: "vercel.redeploy", mode: "autonomy" }),
      { toolName: "integrations.vercel.redeploy", mode: "autonomy" },
    );
  });
});
