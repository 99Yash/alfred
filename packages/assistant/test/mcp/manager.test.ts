import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { closeConnections, db } from "@alfred/db";
import {
  mcpConnections,
  mcpOauthAuthorizationAttempts,
  mcpOauthCredentials,
  user,
} from "@alfred/db/schemas";
import type { Tool } from "@modelcontextprotocol/client";
import { eq, inArray, like } from "drizzle-orm";

import { McpConnectionManager } from "../../src/connections/mcp/manager";
import {
  claimRecoverableConnection,
  ensureConnection,
  listRecoverableConnectionIds,
  readConnection,
  updateConnection,
  updateConnectionUnlessDisconnected,
} from "../../src/connections/mcp/persistence";
import { permissiveMcpEndpointAuthorizerForTests } from "../../src/connections/mcp/test-support";
import { dbBackedSkip } from "../support/db-backed";
import { unsealedTestSecret } from "../support/unsealed-secret";
import { McpRawClient } from "../../src/connections/mcp/client";
import type {
  McpNegotiatedServer,
  McpProtocolCallResult,
  McpProtocolClient,
  McpProtocolPage,
} from "../../src/connections/mcp/protocol";

/**
 * DB-backed connection manager tests. A real `McpRawClient` runs over a fake `McpProtocolClient`
 * via the `clientFactory` seam, so connect, refresh, publish, and status run with no socket. Needs `DATABASE_URL`.
 */
const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-mcpmgr-";

const createdUserIds: string[] = [];

class FakeProtocol implements McpProtocolClient {
  tools: Tool[];
  callResult: McpProtocolCallResult = { content: [{ type: "text", text: "ok" }] };
  negotiated: McpNegotiatedServer = {
    protocolEra: "pre_2026_07_28",
    protocolVersion: "2025-11-25",
    mirrorsParamHeaders: false,
    serverName: "fake",
    serverVersion: "1",
    hasTools: true,
    toolsListChanged: true,
  };

  /** Set to reject `connect()`. */
  connectError: Error | null = null;
  #toolsChanged: (() => void | Promise<void>) | null = null;

  constructor(tools: Tool[]) {
    this.tools = tools;
  }

  async connect(): Promise<McpNegotiatedServer> {
    if (this.connectError) throw this.connectError;

    return this.negotiated;
  }
  async close(): Promise<void> {}
  async listTools(): Promise<McpProtocolPage> {
    return { tools: this.tools, ttlMs: 0, cacheScope: "private" };
  }
  async callTool(): Promise<McpProtocolCallResult> {
    return this.callResult;
  }
  onToolsChanged(handler: () => void | Promise<void>): void {
    this.#toolsChanged = handler;
  }
  onConnectionUnhealthy(): void {}
  async emitToolsChanged(): Promise<void> {
    await this.#toolsChanged?.();
  }
}

function tool(name: string): Tool {
  return {
    name,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  };
}

async function seedConnection(): Promise<string> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Test User", email: `${userId}@example.test` });

  const conn = await ensureConnection({
    userId,
    label: "Test MCP",
    instanceKey: "default",
    canonicalResource: `mcp://test/${randomUUID()}`,
    endpoint: new URL("https://mcp.example.test/mcp"),
  });

  return conn.id;
}

function managerWith(
  protocol: FakeProtocol,
  beforeClient?: () => Promise<void>,
): McpConnectionManager {
  return new McpConnectionManager({
    clientFactory: async (connection) => {
      await beforeClient?.();

      return new McpRawClient({
        auth: { mode: "none" },
        connectionId: connection.id,
        endpoint: connection.server,
        endpointAuthorizer: permissiveMcpEndpointAuthorizerForTests(),
        protocolFactory: () => protocol,
      });
    },
  });
}

/** What a grant store does: a credential with a token, selected on the connection. */
async function storeGrantForTest(connectionId: string, userId: string): Promise<void> {
  const [credential] = await db()
    .insert(mcpOauthCredentials)
    .values({
      userId,
      connectionId,
      issuer: "https://auth.adopt.example.test",
      accessToken: unsealedTestSecret("adopted-access-token"),
      tokenType: "bearer",
    })
    .returning({ id: mcpOauthCredentials.id });

  assert.ok(credential);
  await db()
    .update(mcpConnections)
    .set({ credentialId: credential.id })
    .where(eq(mcpConnections.id, connectionId));
}

/** A time after the quiet window of a row written now, and before a live attempt ends. */
function afterQuiet(): Date {
  return new Date(Date.now() + 3 * 60_000);
}

async function recoverableIds(): Promise<string[]> {
  return listRecoverableConnectionIds(afterQuiet(), 100_000);
}

async function insertAttempt(connectionId: string, userId: string, ttlMs: number): Promise<void> {
  await db()
    .insert(mcpOauthAuthorizationAttempts)
    .values({
      userId,
      connectionId,
      stateHash: `state_${randomUUID()}`,
      expiresAt: new Date(Date.now() + ttlMs),
    });
}

describe("mcp connection manager (DB-backed)", { skip: SKIP }, () => {
  before(async () => {
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
  });

  after(async () => {
    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeConnections();
  });

  test("an owner open connects, publishes the catalog, and marks ready", async () => {
    const connId = await seedConnection();
    const protocol = new FakeProtocol([tool("tool_a")]);
    const manager = managerWith(protocol);

    const client = await manager.openForOwner(connId);
    assert.ok(client.catalog);

    const row = await readConnection(connId);
    assert.equal(row?.status, "ready");
    assert.equal(row.negotiatedProtocolVersion, "2025-11-25");
    assert.ok(row.currentCatalogRevisionId);
    assert.ok(row.lastConnectedAt);
  });

  test("refreshCatalog is idempotent then advances on a catalog change", async () => {
    const connId = await seedConnection();
    const protocol = new FakeProtocol([tool("tool_a")]);
    const manager = managerWith(protocol);

    await manager.openForOwner(connId);
    const firstRevisionId = (await readConnection(connId))?.currentCatalogRevisionId;

    // Same tools give the same revision; the pointer does not move.
    await manager.refreshCatalog(connId);
    assert.equal((await readConnection(connId))?.currentCatalogRevisionId, firstRevisionId);

    // A changed catalog mints a new revision and advances the pointer.
    protocol.tools = [tool("tool_a"), tool("tool_b")];
    const snapshot = await manager.refreshCatalog(connId);
    assert.equal(snapshot.tools.length, 2);
    assert.notEqual((await readConnection(connId))?.currentCatalogRevisionId, firstRevisionId);
  });

  test("list_changed clears and replaces the durable catalog revision", async () => {
    const connId = await seedConnection();
    const protocol = new FakeProtocol([tool("tool_a")]);
    const manager = managerWith(protocol);

    await manager.openForOwner(connId);
    const first = await readConnection(connId);
    assert.ok(first?.currentCatalogRevisionId);

    protocol.tools = [tool("tool_b")];
    await protocol.emitToolsChanged();
    await manager.getReadyClient(connId);

    const second = await readConnection(connId);
    assert.equal(second?.status, "ready");
    assert.ok(second.currentCatalogRevisionId);
    assert.notEqual(second.currentCatalogRevisionId, first.currentCatalogRevisionId);
  });

  test("callTool routes through the ready client against the live revision", async () => {
    const connId = await seedConnection();
    const protocol = new FakeProtocol([tool("tool_a")]);
    const manager = managerWith(protocol);

    const client = await manager.openForOwner(connId);
    const revision = client.catalog?.revision;
    assert.ok(revision);

    const envelope = await manager.callTool(
      { kind: "mcp", connectionId: connId, remoteName: "tool_a", catalogRevision: revision },
      {},
    );

    assert.equal(envelope.outcome, "completed");
    assert.equal(envelope.toolName, "tool_a");
  });

  test("a failed connect records a BOUNDED, REDACTED lastError", async () => {
    const connId = await seedConnection();
    // The real `StreamableHTTPError` inlines the whole upstream body in its message.
    // An MCP server is the least trusted party, so this column must never store the body verbatim.
    const secret = "sk-live-abcdef0123456789";
    const protocol = new FakeProtocol([tool("tool_a")]);
    protocol.connectError = new Error(
      `Error POSTing to endpoint: {"authorization":"Bearer ${secret}","detail":"${"x".repeat(2_000)}"}`,
    );
    const manager = managerWith(protocol);

    await assert.rejects(() => manager.openForOwner(connId));

    const row = await readConnection(connId);
    assert.equal(row?.status, "failed");
    const lastError = row.lastError ?? "";
    assert.ok(!lastError.includes(secret), "the upstream body's token must not be persisted");
    assert.match(lastError, /\[\+\d+ chars\]$/, "an over-long body must read as clipped");
    assert.ok(lastError.length < 600, `lastError should be bounded, got ${lastError.length}`);
  });

  test("an adopted grant is recoverable from its store until its new client opens", async () => {
    const connId = await seedConnection();
    const ownerId = (await readConnection(connId))?.userId;
    assert.ok(ownerId);
    let reachedOpen: (() => void) | undefined;
    let releaseOpen: (() => void) | undefined;
    const atOpen = new Promise<void>((resolve) => (reachedOpen = resolve));
    const held = new Promise<void>((resolve) => (releaseOpen = resolve));

    const manager = managerWith(new FakeProtocol([tool("tool_a")]), async () => {
      reachedOpen?.();
      await held;
    });

    assert.ok(!(await recoverableIds()).includes(connId), "a new row is not recoverable");

    const adoption = manager.adoptGrant(connId, ownerId, () => storeGrantForTest(connId, ownerId));
    await atOpen;

    // A process stop here leaves this row. The recovery pass must find it.
    const pending = await readConnection(connId);
    assert.equal(pending?.status, "connecting");
    assert.ok(pending.lastError, "the tile shows why the row is pending");
    assert.ok((await recoverableIds()).includes(connId));

    releaseOpen?.();
    assert.deepEqual(await adoption, { outcome: "connected" });

    const opened = await readConnection(connId);
    assert.equal(opened?.status, "ready");
    assert.equal(opened.lastError, null);
    assert.ok(!(await recoverableIds()).includes(connId), "a ready row is not recoverable");
  });

  test("disconnect closes the client and marks the row disconnected", async () => {
    const connId = await seedConnection();
    const manager = managerWith(new FakeProtocol([tool("tool_a")]));

    await manager.openForOwner(connId);
    const ownerId = (await readConnection(connId))?.userId;
    assert.ok(ownerId);
    await manager.disconnect(connId, ownerId);
    assert.equal((await readConnection(connId))?.status, "disconnected");
  });

  test("a consent teardown keeps a row with a grant recoverable and drops its old error", async () => {
    const connId = await seedConnection();
    const ownerId = (await readConnection(connId))?.userId;
    assert.ok(ownerId);
    await storeGrantForTest(connId, ownerId);
    const manager = managerWith(new FakeProtocol([tool("tool_a")]));
    await manager.openForOwner(connId);
    await updateConnection(connId, { lastError: "an older fault", lastErrorCode: null });

    await manager.closeForConsent(connId, ownerId);

    const row = await readConnection(connId);
    assert.equal(row?.status, "connecting");
    assert.equal(row.lastError, null);
    assert.equal(row.currentCatalogRevisionId, null, "the door drops the live catalog");
    assert.ok(
      !(await listRecoverableConnectionIds(new Date(), 100_000)).includes(connId),
      "the quiet window holds the row",
    );
    assert.ok((await recoverableIds()).includes(connId));
  });

  test("a consent teardown of a row with no grant asks for the consent", async () => {
    const connId = await seedConnection();
    const ownerId = (await readConnection(connId))?.userId;
    assert.ok(ownerId);

    await managerWith(new FakeProtocol([])).closeForConsent(connId, ownerId);

    const row = await readConnection(connId);
    assert.equal(row?.status, "auth_required", "only the owner can continue");
    assert.ok(row.lastError);
  });

  test("an abandoned consent goes back to the stored grant one time", async () => {
    const connId = await seedConnection();
    const ownerId = (await readConnection(connId))?.userId;
    assert.ok(ownerId);
    await storeGrantForTest(connId, ownerId);
    // The state after the redirect: the consent door wrote `auth_required`.
    await updateConnection(connId, {
      status: "auth_required",
      lastError: "Additional permissions require your consent.",
      lastErrorCode: null,
    });
    assert.ok(!(await recoverableIds()).includes(connId), "no consent was started");

    await insertAttempt(connId, ownerId, -60_000);
    await insertAttempt(connId, ownerId, -30_000);
    assert.equal((await recoverableIds()).filter((id) => id === connId).length, 1);

    // A second tab holds the row.
    await insertAttempt(connId, ownerId, 5 * 60_000);
    assert.ok(!(await recoverableIds()).includes(connId));
    assert.equal(await claimRecoverableConnection(connId, afterQuiet()), false);
    await db()
      .update(mcpOauthAuthorizationAttempts)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(mcpOauthAuthorizationAttempts.connectionId, connId));

    assert.equal(await claimRecoverableConnection(connId, afterQuiet()), true);
    assert.equal((await readConnection(connId))?.status, "connecting", "a stop here can recover");
    assert.equal(
      await claimRecoverableConnection(connId, new Date()),
      false,
      "the claim moved the schedule",
    );

    await managerWith(new FakeProtocol([tool("tool_a")])).reopenForRecovery(connId);
    assert.equal((await readConnection(connId))?.status, "ready");

    // The claim used up the abandoned consent, so a later fault waits for the owner.
    await updateConnection(connId, { status: "auth_required" });
    assert.ok(!(await recoverableIds()).includes(connId));
  });

  test("recovery does not take a row that the owner disconnected after the page read", async () => {
    const connId = await seedConnection();
    const ownerId = (await readConnection(connId))?.userId;
    assert.ok(ownerId);
    await storeGrantForTest(connId, ownerId);
    await updateConnection(connId, { status: "connecting" });
    assert.ok((await recoverableIds()).includes(connId));

    await managerWith(new FakeProtocol([])).disconnect(connId, ownerId);

    assert.equal(await claimRecoverableConnection(connId, afterQuiet()), false);
    assert.equal(
      await updateConnectionUnlessDisconnected(connId, { status: "auth_required" }),
      false,
    );
    assert.equal((await readConnection(connId))?.status, "disconnected");
  });

  test("a rename does not move the recovery schedule", async () => {
    const connId = await seedConnection();
    await updateConnection(connId, { status: "connecting" });
    const before = (await readConnection(connId))?.recoveryDueAt;
    assert.ok(before);

    await updateConnection(connId, { label: "Renamed" });
    assert.deepEqual((await readConnection(connId))?.recoveryDueAt, before);
  });
});
