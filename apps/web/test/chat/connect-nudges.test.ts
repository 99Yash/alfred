import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { IntegrationStatus } from "../../src/lib/integrations/integrations";
import {
  presentConnectNudges,
  splitPersistedToolCalls,
} from "../../src/routes/-chat/connect-nudges";

/** Typed constructor: a misspelled status is a compile error, not a drift. */
function statuses(
  ...entries: ReadonlyArray<readonly [string, IntegrationStatus]>
): ReadonlyMap<string, IntegrationStatus> {
  return new Map(entries);
}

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
        connectNudge: { integration: "gmail", action: "connect" },
      },
      {
        toolCallId: "t3",
        toolName: "contacts.get",
        status: "failed",
        segmentIndex: 0,
        connectNudge: { integration: "contacts", action: "reconnect" },
      },
    ]);

    assert.deepEqual(
      cards.map((c) => c.toolCallId),
      ["t1", "t3"],
    );
    assert.deepEqual(nudges, [
      { integration: "gmail", action: "connect" },
      { integration: "contacts", action: "reconnect" },
    ]);
  });

  test("repeated bounces for one integration keep position but take the last offer", () => {
    const { cards, nudges } = splitPersistedToolCalls([
      {
        toolCallId: "a",
        toolName: "contacts.search",
        status: "failed",
        segmentIndex: 0,
        nonExecution: true,
        connectNudge: { integration: "gmail", action: "connect" },
      },
      {
        toolCallId: "b",
        toolName: "vercel.list_projects",
        status: "failed",
        segmentIndex: 1,
        nonExecution: true,
        connectNudge: { integration: "vercel", action: "connect" },
      },
      {
        toolCallId: "c",
        toolName: "contacts.get",
        status: "failed",
        segmentIndex: 2,
        nonExecution: true,
        connectNudge: { integration: "gmail", action: "reconnect" },
      },
    ]);

    // Same rule as the live stream: first position stays, last offer wins, so a reload matches.
    assert.deepEqual(nudges, [
      { integration: "gmail", action: "reconnect" },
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
    const [view] = presentConnectNudges(
      [{ integration: "gmail", action: "connect" }],
      statuses(["gmail", "available"]),
    );

    assert.ok(view);
    assert.equal(view.slug, "gmail");
    assert.equal(view.name, "Gmail");
    assert.equal(view.line, "Gmail isn't connected.");
    assert.equal(view.cta, "Connect Gmail");
  });

  test("needs_reauth reads as a reconnect offer", () => {
    const [view] = presentConnectNudges(
      [{ integration: "github", action: "reconnect" }],
      statuses(["github", "available"]),
    );

    assert.ok(view);
    assert.equal(view.line, "GitHub needs to be reconnected.");
    assert.equal(view.cta, "Reconnect GitHub");
  });

  test("an already-connected provider is no longer offered", () => {
    assert.deepEqual(
      presentConnectNudges(
        [{ integration: "gmail", action: "connect" }],
        statuses(["gmail", "connected"]),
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
      statuses(["calendar", "available"]),
    );

    assert.ok(view);
    assert.equal(view.slug, "calendar");
  });
});
