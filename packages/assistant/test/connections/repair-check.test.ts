import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { INTEGRATIONS, type McpConnectionAlert } from "@alfred/contracts";
import type { RepairCheckItem } from "@alfred/contracts/app-errors";

import { checkRepairs } from "../../src/connections/repair-check";

// The decision of `checkRepairs` (ADR-0138 amendment 2026-12-07, decision 1). Every read is a stub,
// so no database is needed.

type Reads = NonNullable<Parameters<typeof checkRepairs>[2]>;

type CredentialRows = Awaited<ReturnType<Reads["credentialRows"]>>;

type CredentialRow = NonNullable<ReturnType<CredentialRows["get"]>>[number];

type McpRow = Awaited<ReturnType<Reads["mcpRows"]>>[number];

const GMAIL_READ = INTEGRATIONS.gmail.credential.readScopes.anyOf[0];

const CONTACTS_SAVED = INTEGRATIONS.contacts.credential.grants.saved[0];

const CONTACTS_OTHER = INTEGRATIONS.contacts.credential.grants.other[0];

function googleRow(input: {
  readonly accountId: string;
  readonly scopes: readonly string[];
  readonly status?: CredentialRow["status"];
}): CredentialRow {
  return {
    credentialId: `cred_${input.accountId}`,
    accountId: input.accountId,
    status: input.status ?? "active",
    scopes: new Set(input.scopes),
    installationId: null,
    accountLabel: `${input.accountId}@example.com`,
    metadata: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
  };
}

function alertFor(connectionId: string): McpConnectionAlert {
  return {
    connectionId,
    label: "Linear",
    status: "ready",
    credentialUnopenable: false,
    missingScopes: [],
    lastError: null,
    lastConnectedAt: null,
    repair: "reconnect",
  };
}

function reads(input: {
  readonly google?: readonly CredentialRow[];
  readonly mcpRows?: readonly McpRow[];
  readonly alerts?: readonly McpConnectionAlert[] | Error;
}): Reads {
  return {
    credentialRows: async () =>
      new Map(input.google === undefined ? [] : [["google", [...input.google]]]),
    mcpRows: async () => [...(input.mcpRows ?? [])],
    mcpAlerts: async () => {
      if (input.alerts instanceof Error) throw input.alerts;

      return input.alerts ?? [];
    },
    deliveryHealth: async () => "unknown",
  };
}

function reconnectAccount(
  accountId: string,
  needs: Extract<RepairCheckItem, { action: "reconnect" }>["needs"],
): RepairCheckItem {
  return {
    action: "reconnect",
    integrations: ["gmail"],
    target: { kind: "account", provider: "google", accountId, address: `${accountId}@example.com` },
    needs,
  };
}

function reconnectMcp(connectionId: string): RepairCheckItem {
  return {
    action: "reconnect",
    integrations: ["mcp"],
    target: { kind: "mcp_connection", connectionId },
    needs: [{ kind: "reauth" }],
  };
}

const REAUTH = [{ kind: "reauth" }] as const;

describe("checkRepairs: connect", () => {
  test("is usable when each integration has a row that passes its connected rule", async () => {
    const states = await checkRepairs(
      "user_1",
      [{ action: "connect", integrations: ["gmail"] }],
      reads({ google: [googleRow({ accountId: "a", scopes: [GMAIL_READ] })] }),
    );

    assert.deepEqual(states, ["usable"]);
  });

  test("needs a repair when no row passes, or the only row is not active", async () => {
    const states = await checkRepairs(
      "user_1",
      [
        { action: "connect", integrations: ["gmail"] },
        { action: "connect", integrations: ["gmail", "contacts"] },
      ],
      reads({
        google: [
          googleRow({ accountId: "a", scopes: [GMAIL_READ], status: "needs_reauth" }),
          googleRow({ accountId: "b", scopes: [GMAIL_READ] }),
        ],
      }),
    );

    // Row `b` connects Gmail. No row holds a Contacts scope, so the second offer stays.
    assert.deepEqual(states, ["usable", "needs_repair"]);
  });
});

describe("checkRepairs: reconnect of an account", () => {
  test("is usable only when the named account is active and holds each need", async () => {
    const states = await checkRepairs(
      "user_1",
      [reconnectAccount("a", [...REAUTH]), reconnectAccount("b", [...REAUTH])],
      reads({
        google: [
          googleRow({ accountId: "a", scopes: [GMAIL_READ] }),
          googleRow({ accountId: "b", scopes: [GMAIL_READ], status: "needs_reauth" }),
        ],
      }),
    );

    assert.deepEqual(states, ["usable", "needs_repair"]);
  });

  test("another healthy account does not repair the named one", async () => {
    const states = await checkRepairs(
      "user_1",
      [reconnectAccount("a", [...REAUTH])],
      reads({ google: [googleRow({ accountId: "b", scopes: [GMAIL_READ] })] }),
    );

    // A removed account stays `needs_repair`: its reconnect adds it back.
    assert.deepEqual(states, ["needs_repair"]);
  });

  test("a scope need holds when any alternative of an anyOf rule is granted", async () => {
    const item = (accountId: string): RepairCheckItem => ({
      ...reconnectAccount(accountId, [{ kind: "scopes", rules: [{ anyOf: [CONTACTS_SAVED] }] }]),
      integrations: ["contacts"],
    });

    const states = await checkRepairs(
      "user_1",
      [item("saved"), item("other")],
      reads({
        google: [
          googleRow({ accountId: "saved", scopes: [CONTACTS_SAVED] }),
          // Contacts is connected through the other source, but the read needs the saved grant.
          googleRow({ accountId: "other", scopes: [CONTACTS_OTHER] }),
        ],
      }),
    );

    assert.deepEqual(states, ["usable", "needs_repair"]);
  });
});

describe("checkRepairs: reconnect of an MCP connection", () => {
  test("gives each state from the row and the alerts", async () => {
    const states = await checkRepairs(
      "user_1",
      [
        reconnectMcp("ready"),
        reconnectMcp("alerted"),
        reconnectMcp("connecting"),
        reconnectMcp("disconnected"),
        reconnectMcp("removed"),
      ],
      reads({
        mcpRows: [
          { id: "ready", status: "ready", grantedScopes: [] },
          { id: "alerted", status: "ready", grantedScopes: [] },
          { id: "connecting", status: "connecting", grantedScopes: [] },
          { id: "disconnected", status: "disconnected", grantedScopes: [] },
        ],
        alerts: [alertFor("alerted")],
      }),
    );

    assert.deepEqual(states, ["usable", "needs_repair", "needs_repair", "gone", "gone"]);
  });

  test("a failed alert read is unknown, not healthy", async () => {
    const states = await checkRepairs(
      "user_1",
      [reconnectMcp("ready"), { action: "connect", integrations: ["gmail"] }],
      reads({
        google: [googleRow({ accountId: "a", scopes: [GMAIL_READ] })],
        mcpRows: [{ id: "ready", status: "ready", grantedScopes: [] }],
        alerts: new Error("alert read failed"),
      }),
    );

    // Only the MCP item depends on the alert read.
    assert.deepEqual(states, ["unknown", "usable"]);
  });

  test("a failed credential read fails the whole check", async () => {
    const failing: Reads = {
      ...reads({}),
      credentialRows: async () => {
        throw new Error("credential read failed");
      },
    };

    await assert.rejects(
      checkRepairs("user_1", [{ action: "connect", integrations: ["gmail"] }], failing),
      /credential read failed/,
    );
  });
});
