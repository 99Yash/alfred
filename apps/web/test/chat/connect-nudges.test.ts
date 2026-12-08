import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { ChatConnectNudge } from "@alfred/contracts";
import type { RepairState } from "@alfred/contracts/app-errors";
import {
  presentRepairGroups,
  repairGroups,
  splitPersistedToolCalls,
} from "../../src/routes/-chat/connect-nudges";

/** The rows for these facts when the server answers `states`, one for each row. */
function rows(
  nudges: readonly ChatConnectNudge[],
  states: readonly RepairState[] | "failed" | undefined,
) {
  return presentRepairGroups(repairGroups(nudges), states, undefined);
}

const CONTACTS_REAUTH = {
  integration: "contacts",
  action: "reconnect",
  repair: {
    target: { kind: "account", provider: "google", accountId: "acct_1", address: "me@example.com" },
    need: { kind: "reauth" },
  },
} as const;

const GITHUB_REAUTH = {
  integration: "github",
  action: "reconnect",
  repair: {
    target: { kind: "account", provider: "github", accountId: "42", address: "octocat" },
    need: { kind: "reauth" },
  },
} as const;

describe("splitPersistedToolCalls", () => {
  test("bounce entries leave the card list; a call that ran keeps its card beside its offer", () => {
    const { cards, nudges } = splitPersistedToolCalls([
      {
        toolCallId: "t1",
        toolName: "integrations.contacts.search",
        status: "succeeded",
        segmentIndex: 0,
      },
      {
        toolCallId: "t2",
        toolName: "integrations.contacts.search",
        status: "failed",
        segmentIndex: 0,
        nonExecution: true,
        connectNudges: [{ integration: "gmail", action: "connect" }],
      },
      {
        toolCallId: "t3",
        toolName: "integrations.contacts.get",
        status: "failed",
        segmentIndex: 0,
        connectNudges: [CONTACTS_REAUTH],
      },
    ]);

    assert.deepEqual(
      cards.map((c) => c.toolCallId),
      ["t1", "t3"],
    );
    assert.deepEqual(nudges, [{ integration: "gmail", action: "connect" }, CONTACTS_REAUTH]);
  });

  test("repeated bounces keep the first fact for each key, and two needs stay two facts", () => {
    const { cards, nudges } = splitPersistedToolCalls([
      {
        toolCallId: "a",
        toolName: "integrations.contacts.search",
        status: "failed",
        segmentIndex: 0,
        nonExecution: true,
        connectNudges: [CONTACTS_REAUTH],
      },
      {
        toolCallId: "b",
        toolName: "integrations.vercel.listProjects",
        status: "failed",
        segmentIndex: 1,
        nonExecution: true,
        connectNudges: [{ integration: "vercel", action: "connect" }],
      },
      {
        toolCallId: "c",
        toolName: "integrations.contacts.get",
        status: "failed",
        segmentIndex: 2,
        nonExecution: true,
        connectNudges: [CONTACTS_REAUTH, { ...CONTACTS_REAUTH, integration: "gmail" }],
      },
    ]);

    // Same rule as the live stream, so a reload matches. A later fact never replaces an earlier one.
    assert.deepEqual(nudges, [
      CONTACTS_REAUTH,
      { integration: "vercel", action: "connect" },
      { ...CONTACTS_REAUTH, integration: "gmail" },
    ]);
    assert.deepEqual(cards, []);
  });
});

describe("presentRepairGroups", () => {
  test("no views while the server checks", () => {
    assert.deepEqual(rows([{ integration: "gmail", action: "connect" }], undefined), []);
  });

  test("an unconnected provider resolves to a view with copy and route param", () => {
    const [view] = rows([{ integration: "gmail", action: "connect" }], ["needs_repair"]);

    assert.ok(view);
    assert.equal(view.line, "Gmail isn't connected.");
    assert.equal(view.cta, "Connect Gmail");
  });

  test("a dead sign-in reads as a reconnect offer that names its account", () => {
    const [view] = rows([GITHUB_REAUTH], ["needs_repair"]);

    assert.ok(view);
    assert.equal(view.line, "GitHub on octocat needs to be reconnected.");
    assert.equal(view.cta, "Reconnect GitHub");
    assert.equal(view.label, "Reconnect GitHub for octocat");
  });

  test("a target that the server reads as usable is no longer offered", () => {
    assert.deepEqual(rows([{ integration: "gmail", action: "connect" }], ["usable"]), []);
  });

  test("a provider with no connect flow offers nothing it cannot honour", () => {
    assert.deepEqual(
      repairGroups([
        { integration: "slack", action: "connect" },
        { integration: "imessage", action: "connect" },
        { integration: "mcp", action: "connect" },
      ]),
      [],
    );
  });

  test("the Google products share one connect row", () => {
    const groups = repairGroups([
      { integration: "calendar", action: "connect" },
      { integration: "sheets", action: "connect" },
    ]);

    assert.equal(groups.length, 1);
    const [view] = presentRepairGroups(groups, ["needs_repair"], undefined);

    assert.ok(view);
    assert.equal(view.cta, "Connect Google");
  });
});
