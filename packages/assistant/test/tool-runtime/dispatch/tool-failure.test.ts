import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { z } from "zod";
import { parseIanaTimezone } from "@alfred/contracts";
import { GoogleCredentialSelectionError } from "@alfred/integrations/google";

import { dispatchToolCall } from "../../../src/tool-runtime/internal/dispatch";
import { clearToolRegistryForTests, liveTool } from "@alfred/assistant/tool-runtime";
import { FIRST_STEP } from "../../support/first-step";
import { _setDispatchTraceSinksForTests } from "../../../src/tool-runtime/internal/dispatch/pipeline";
import { registerTool } from "../../../src/tool-runtime/internal/registry";
import { completedToolCall } from "../../../src/tool-runtime/internal/result-routing";
import { stubIntegrationHealthForTests } from "../../../src/tool-runtime/test-support";

/**
 * Typed-failures plan section 2, the mid-call reauth sequence: the floor admits the tool, then
 * Google refuses the refresh token inside it. The owned token read turns the refusal into a
 * selection error with its row. The same turn must name the repair, so the model reads
 * `reauth_required` and the chat gets the Reconnect offer for that account (ADR-0138 amendment
 * 2026-12-07). A real error instance goes through the real catch site, because a plain object
 * would not prove the class mapping.
 */

const restores: Array<() => void> = [];

beforeEach(() => {
  restores.push(
    _setDispatchTraceSinksForTests({
      rejectionRecorder: () => {},
      toolSpanStarter: () => ({ success: () => {}, error: () => {} }),
    }),
    stubIntegrationHealthForTests(["contacts"]),
  );
});

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  clearToolRegistryForTests();
});

describe("a typed integration failure crosses the tool seam as a catalog code", () => {
  test("a dead Google refresh token gives reauth_required and a Reconnect offer", async () => {
    registerTool(
      liveTool({
        integration: "contacts",
        name: "integrations.contacts.get",
        riskTier: "no_risk",
        replay: "safe",
        lifetime: "thread",
        description: "test contacts read whose refresh token is dead",
        // The fast path runs with no database. The staged path calls the same classifier.
        staging: "fast_path",
        policyGateWaiver: "test fixture: a read that only throws",
        inputSchema: z.object({}).loose(),
        execute: async () => {
          throw new GoogleCredentialSelectionError("contacts", {
            reason: "reauth_required",
            account: { accountId: "sub_1", accountLabel: "owner@example.com" },
          });
        },
      }),
    );

    const call = { toolCallId: "tc_1", toolName: "integrations.contacts.get" as const, input: {} };

    const result = await dispatchToolCall({
      runId: "run_1",
      stepId: "dispatch-tools",
      toolCallId: call.toolCallId,
      userId: "user_1",
      timezone: parseIanaTimezone("UTC"),
      runContext: { caller: "boss", interaction: "background" },
      ...FIRST_STEP,
      toolName: call.toolName,
      input: call.input,
      activeTools: [call.toolName],
      caller: "boss",
    });

    assert.equal(result.kind, "failed");
    assert.equal(result.error.code, "reauth_required");
    assert.deepEqual(result.error.params, { integration: "contacts" });

    const repair = {
      target: {
        kind: "account",
        provider: "google",
        accountId: "sub_1",
        address: "owner@example.com",
      },
      need: { kind: "reauth" },
    } as const;

    assert.deepEqual(result.error.fix, { kind: "reconnect", integration: "contacts", repair });
    assert.doesNotMatch(result.error.message, /owner@example\.com/);

    const completed = completedToolCall(call, result);
    assert.deepEqual(completed.connectNudges, [
      { integration: "contacts", action: "reconnect", repair },
    ]);
    assert.equal(completed.nonExecution, false);
  });
});
