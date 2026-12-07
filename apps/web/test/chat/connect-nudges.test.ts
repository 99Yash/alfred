import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  LIVE_PROVIDER_SLUGS,
  recordFromKeys,
  type IntegrationHealth,
  type LiveProviderSlug,
} from "@alfred/contracts";
import {
  presentConnectNudges,
  splitPersistedToolCalls,
  type RepairProof,
} from "../../src/routes/-chat/connect-nudges";

/** Typed constructor: a misspelled slug or health is a compile error, not a drift. */
function statuses(
  ...entries: ReadonlyArray<readonly [LiveProviderSlug, IntegrationHealth]>
): RepairProof {
  const health = new Map(entries);

  return {
    status: {
      integrations: recordFromKeys(LIVE_PROVIDER_SLUGS, (slug) => ({
        health: health.get(slug) ?? null,
        accounts: [],
      })),
      providers: {},
      mcpAlerts: [],
    },
    mcpConnections: undefined,
  };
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
        toolName: "contacts.search",
        status: "succeeded",
        segmentIndex: 0,
      },
      {
        toolCallId: "t2",
        toolName: "contacts.search",
        status: "failed",
        segmentIndex: 0,
        nonExecution: true,
        connectNudges: [{ integration: "gmail", action: "connect" }],
      },
      {
        toolCallId: "t3",
        toolName: "contacts.get",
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

  test("repeated bounces for one target keep position but take the last offer", () => {
    const { cards, nudges } = splitPersistedToolCalls([
      {
        toolCallId: "a",
        toolName: "contacts.search",
        status: "failed",
        segmentIndex: 0,
        nonExecution: true,
        connectNudges: [CONTACTS_REAUTH],
      },
      {
        toolCallId: "b",
        toolName: "vercel.list_projects",
        status: "failed",
        segmentIndex: 1,
        nonExecution: true,
        connectNudges: [{ integration: "vercel", action: "connect" }],
      },
      {
        toolCallId: "c",
        toolName: "contacts.get",
        status: "failed",
        segmentIndex: 2,
        nonExecution: true,
        connectNudges: [{ ...CONTACTS_REAUTH, integration: "gmail" }],
      },
    ]);

    // Same rule as the live stream: first position stays, last offer wins, so a reload matches.
    assert.deepEqual(nudges, [
      { ...CONTACTS_REAUTH, integration: "gmail" },
      { integration: "vercel", action: "connect" },
    ]);
    assert.deepEqual(cards, []);
  });
});

describe("presentConnectNudges", () => {
  test("no views while credential queries are loading", () => {
    assert.deepEqual(
      presentConnectNudges([{ integration: "gmail", action: "connect" }], undefined),
      [],
    );
  });

  test("an unconnected provider resolves to a view with copy and route param", () => {
    const [view] = presentConnectNudges([{ integration: "gmail", action: "connect" }], statuses());

    assert.ok(view);
    assert.equal(view.integration, "gmail");
    assert.equal(view.name, "Gmail");
    assert.equal(view.line, "Gmail isn't connected.");
    assert.equal(view.cta, "Connect Gmail");
  });

  test("needs_reauth reads as a reconnect offer", () => {
    const [view] = presentConnectNudges([GITHUB_REAUTH], statuses(["github", "needs_reauth"]));

    assert.ok(view);
    assert.equal(view.line, "GitHub on octocat needs to be reconnected.");
    assert.equal(view.cta, "Reconnect GitHub");
  });

  test("an already-connected provider is no longer offered", () => {
    assert.deepEqual(
      presentConnectNudges(
        [{ integration: "gmail", action: "connect" }],
        statuses(["gmail", "active"]),
      ),
      [],
    );
  });

  test("a provider with no connect flow offers nothing it cannot honour", () => {
    assert.deepEqual(
      presentConnectNudges(
        [
          { integration: "slack", action: "connect" },
          { integration: "imessage", action: "connect" },
          { integration: "mcp", action: "connect" },
        ],
        statuses(),
      ),
      [],
    );
  });

  test("a Google product keys on its own slug", () => {
    const [view] = presentConnectNudges(
      [{ integration: "calendar", action: "connect" }],
      statuses(),
    );

    assert.ok(view);
    assert.equal(view.integration, "calendar");
  });
});
