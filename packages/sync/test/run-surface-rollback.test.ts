import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolveToolModeDecision, type IntegrationRules } from "@alfred/contracts";

import { syncedActionPolicySchema } from "../src/schemas";

// The next build keys an override by the run-surface path and removes the old key
// (run-surface.md decision 16). After a rollback, this build must still read that override.
describe("a rollback after a new policy write", () => {
  test("the override under the run-surface path still gates the tool", () => {
    const written: IntegrationRules = {
      sheets: { mode: "autonomy", toolOverrides: { "integrations.sheets.appendValues": "gated" } },
    };

    assert.deepEqual(resolveToolModeDecision(written, "sheets.append_values", "autonomy"), {
      mode: "gated",
      source: "tool_override",
    });

    const synced = syncedActionPolicySchema.parse({
      userId: "user_1",
      defaultMode: "autonomy",
      integrationRules: written,
      approvalNotifyDelayMs: 0,
      rowVersion: 1,
    });

    assert.deepEqual(
      resolveToolModeDecision(synced.integrationRules, "sheets.append_values", "autonomy"),
      { mode: "gated", source: "tool_override" },
    );
  });
});
