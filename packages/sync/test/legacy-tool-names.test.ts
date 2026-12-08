import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { policySetToolModeArgsSchema } from "../src/mutators/policy";

// An old tab on the new server: the tab queued the mutation before the deploy, under the old name.
describe("a queued policy mutation from before the rename", () => {
  test("the old name maps to its path, so the owner's choice is kept", () => {
    assert.deepEqual(
      policySetToolModeArgsSchema.parse({ toolName: "vercel.redeploy", mode: "autonomy" }),
      { toolName: "integrations.vercel.redeploy", mode: "autonomy" },
    );
  });
});
