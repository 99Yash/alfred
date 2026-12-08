import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { defaultActionPolicy, resolvePolicyMode } from "@alfred/assistant/action-policies";
import {
  _primePolicyCacheForTests,
  clearPolicyCacheForTests,
} from "@alfred/assistant/action-policies/test-support";
import { clearToolRegistryForTests } from "@alfred/assistant/tool-runtime";

import { registerBuiltinTools } from "../../../src/tool-runtime/builtin-tools";
import { listRegisteredTools } from "../../../src/tool-runtime/internal/registry";
import {
  forecastToolApproval,
  toolRequiresApproval,
} from "../../../src/tool-runtime/approval-rule";
import type { ResolvedPolicy } from "../../../src/action-policies/resolve";

/**
 * `forecastToolApproval` keeps gated calls out of the concurrent batch. It mirrors the
 * policy mode and the static risk tier. DB-free: `system.*` resolves to autonomy without a read.
 * Register the builtins first. An empty registry makes every assertion pass vacuously.
 */
describe("forecastToolApproval", () => {
  const userId = "test-would-gate-user";

  before(() => {
    clearToolRegistryForTests();
    registerBuiltinTools();
  });

  after(() => {
    clearToolRegistryForTests();
  });

  test("no_risk system tools never gate — they stay in the concurrent bucket", async () => {
    assert.ok(
      listRegisteredTools().length > 0,
      "the registry must be populated or this asserts nothing",
    );

    for (const name of [
      "system.read_user_context",
      "alfred.run.agents.spawn",
      "system.load_tool",
    ]) {
      assert.equal(await forecastToolApproval(userId, name), "none", name);
    }
  });

  test("unknown tool names never gate", async () => {
    assert.equal(await forecastToolApproval(userId, "bogus.not_a_tool"), "none");
    assert.equal(await forecastToolApproval(userId, "list_events"), "none");
  });
});

/**
 * `high` always confirms, even under autonomy. For a call that is not a confirmed read, lower
 * tiers follow the policy (ADR-0069, ADR-0130 decision 1).
 */
describe("toolRequiresApproval", () => {
  test("high tier always confirms, regardless of policy mode", () => {
    assert.equal(toolRequiresApproval("autonomy", "high", undefined), true);
    assert.equal(toolRequiresApproval("gated", "high", undefined), true);
  });

  test("lower tiers follow the policy mode", () => {
    for (const tier of ["no_risk", "low", "medium"] as const) {
      assert.equal(toolRequiresApproval("autonomy", tier, undefined), false, `autonomy/${tier}`);
      assert.equal(toolRequiresApproval("gated", tier, undefined), true, `gated/${tier}`);
    }
  });
});

const MIRROR_USER_ID = "test-would-gate-mirror-user";

function policy(defaultMode: ResolvedPolicy["defaultMode"]): ResolvedPolicy {
  return { ...defaultActionPolicy(MIRROR_USER_ID), defaultMode, integrationRules: {} };
}

/**
 * The hint and the gate must agree for every registered tool. Two known over-reports:
 * a `resolveRiskTier` tool (the hint has no validated input) and a `fast_path` tool,
 * which returns before the gate. A `question` tool stages under both modes (ADR-0099).
 */
describe("forecastToolApproval mirrors the dispatch gate for every registered tool", () => {
  after(() => {
    clearToolRegistryForTests();
    clearPolicyCacheForTests();
  });

  for (const defaultMode of ["gated", "autonomy"] as const) {
    test(`under a ${defaultMode} policy`, async () => {
      clearToolRegistryForTests();
      registerBuiltinTools();
      clearPolicyCacheForTests();
      _primePolicyCacheForTests(policy(defaultMode));

      const tools = listRegisteredTools();
      assert.ok(tools.length > 0, "the registry must be populated or this asserts nothing");

      for (const tool of tools) {
        const mayAsk =
          tool.resolvesRiskTier ||
          toolRequiresApproval(
            await resolvePolicyMode(MIRROR_USER_ID, tool.name),
            tool.riskTier,
            tool.readClass,
          );

        // ADR-0136 decision 3: Full Autonomy does not waive a lasting effect.
        const expected =
          tool.staging === "question" || tool.staging === "confirm"
            ? "always"
            : mayAsk
              ? tool.lifetime === "lasting" && !tool.resolvesRiskTier
                ? "always"
                : "waivable"
              : "none";

        assert.equal(
          await forecastToolApproval(MIRROR_USER_ID, tool.name),
          expected,
          `${tool.name} (riskTier=${tool.riskTier}, defaultMode=${defaultMode})`,
        );
      }
    });
  }

  /**
   * A `none` here would let the concurrent batch stage a second approval card. `always`: the
   * activation is a lasting effect, so Full Autonomy does not waive it (ADR-0136 decision 3).
   */
  test("alfred.workflows.activate gates — the ADR-0069 high-tier floor outranks system autonomy", async () => {
    clearToolRegistryForTests();
    registerBuiltinTools();
    clearPolicyCacheForTests();
    _primePolicyCacheForTests(policy("autonomy"));

    assert.equal(await forecastToolApproval(MIRROR_USER_ID, "alfred.workflows.activate"), "always");
  });
});
