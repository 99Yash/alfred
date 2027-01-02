import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";

import { hashToolInput, hashToolRequest, isRecord, parseIanaTimezone } from "@alfred/contracts";
import { closeConnections, db } from "@alfred/db";
import {
  actionStagings,
  agentRuns,
  mcpInvocation,
  user,
  userActionPolicies,
} from "@alfred/db/schemas";
import type { Tool } from "@modelcontextprotocol/client";
import { and, eq, inArray, like } from "drizzle-orm";

import { clearPolicyCacheForTests } from "@alfred/assistant/action-policies/test-support";
import { dispatchToolCall } from "../../../src/tool-runtime/dispatch";
import { descriptorHash, type McpCallEnvelope } from "@alfred/assistant/connections/mcp";
import {
  permissiveMcpEndpointAuthorizerForTests,
  publishCatalogRevision,
} from "@alfred/assistant/connections/mcp/test-support";
import { ensureConnection } from "../../../src/connections/mcp/persistence";
import { GITHUB_MCP_ENDPOINT_HREF } from "../../../src/connections/mcp/constants";
import type { McpBrokerOutcome } from "@alfred/assistant/tool-runtime/mcp";
import {
  _setMcpExecutionBrokerForTests,
  upsertToolPolicy,
} from "@alfred/assistant/tool-runtime/mcp/test-support";
import { clearToolRegistryForTests, registerTools } from "@alfred/assistant/tool-runtime";
import { mcpTools } from "../../../src/tool-runtime/internal/tools/mcp";
import { McpConnectionManager } from "../../../src/connections/mcp/manager";
import { McpExecutionBroker, type McpBrokerCallInput } from "../../../src/tool-runtime/mcp/broker";
import {
  _setStagingStoreForTests,
  postgresStagingStore,
} from "../../../src/tool-runtime/internal/dispatch/staging-store";
import { reconcileInflightInvocations } from "../../../src/tool-runtime/mcp/invocations";
import {
  listMcpRecoveryOperations,
  retryMcpRecoveryOperation,
} from "../../../src/tool-runtime/mcp/recovery";
import { closeRedis } from "@alfred/db/redis";
import { dbBackedSkip } from "../../support/db-backed";
import { awaitGate } from "../../support/gate-timeout";
import { asTestDouble } from "../../support/test-double";
import { FIRST_STEP } from "../../support/first-step";
import { McpRawClient } from "../../../src/connections/mcp/client";
import type {
  McpNegotiatedServer,
  McpProtocolCallResult,
  McpProtocolClient,
  McpProtocolPage,
} from "../../../src/connections/mcp/protocol";

const UTC = parseIanaTimezone("UTC");

/**
 * DB-backed tests for the dispatch-to-MCP seam. `mcp.call` is `high` tier, so it
 * stages even under autonomy and reaches the broker only after approval, with
 * `ctx.stagingId` set. `mcp.list_tools` is a local fast-path read with no staging row.
 * The broker is a fake here. `test/mcp/broker.test.ts` covers the real one.
 */
const SKIP = dbBackedSkip("database");

const ID_PREFIX = "test-mcpseam-";

const createdUserIds: string[] = [];

/** Records what the seam handed it and returns `completed`. */
class CapturingBroker {
  lastInput: McpBrokerCallInput | null = null;
  calls = 0;
  result: McpProtocolCallResult = { content: [], structuredContent: { ok: true } };

  async callTool(input: McpBrokerCallInput): Promise<McpBrokerOutcome> {
    this.calls += 1;
    this.lastInput = input;

    const envelope: McpCallEnvelope = {
      connectionId: input.ref.connectionId,
      toolName: input.ref.remoteName,
      catalogRevision: input.ref.catalogRevision,
      outcome: "completed",
      result: this.result,
      provenance: {
        isError: false,
        hasStructuredContent: false,
        outputSchemaValidated: false,
        contentBlockCount: 0,
        contentKinds: {},
      },
    };

    return { status: "completed", invocationId: `inv_${randomUUID().slice(0, 8)}`, envelope };
  }
}

class PausedFirstCallProtocol implements McpProtocolClient {
  readonly firstCallStarted = Promise.withResolvers<void>();
  readonly releaseFirstCall = Promise.withResolvers<void>();
  calls = 0;

  constructor(
    readonly tools: Tool[],
    readonly firstOutcome: "ambiguous" | "succeeded" = "ambiguous",
  ) {}

  async connect(): Promise<McpNegotiatedServer> {
    return {
      protocolEra: "pre_2026_07_28",
      protocolVersion: "2025-11-25",
      mirrorsParamHeaders: false,
      serverName: "paused-test",
      serverVersion: "1",
      hasTools: true,
      toolsListChanged: true,
    };
  }

  async close(): Promise<void> {}

  async listTools(): Promise<McpProtocolPage> {
    return { tools: this.tools, ttlMs: 0, cacheScope: "private" };
  }

  async callTool(): Promise<McpProtocolCallResult> {
    this.calls += 1;

    if (this.calls === 1) {
      this.firstCallStarted.resolve();
      await this.releaseFirstCall.promise;

      if (this.firstOutcome === "ambiguous") {
        throw new Error("first worker crashed after delivery");
      }

      return { content: [{ type: "text", text: "first worker applied" }] };
    }

    return { content: [{ type: "text", text: "successor applied" }] };
  }

  onToolsChanged(): void {}
  onConnectionUnhealthy(): void {}
}

/** The seam calls only `callTool`, which the fake implements. */
function asBroker(fake: CapturingBroker): McpExecutionBroker {
  return asTestDouble<McpExecutionBroker>(fake);
}

async function seedUserAndRun(): Promise<{ userId: string; runId: string }> {
  const userId = `${ID_PREFIX}${randomUUID()}`;
  createdUserIds.push(userId);
  await db()
    .insert(user)
    .values({ id: userId, name: "Test User", email: `${userId}@example.test` });
  const runId = `run_${randomUUID().slice(0, 12)}`;
  await db().insert(agentRuns).values({
    id: runId,
    userId,
    workflowSlug: "chat",
    currentStep: "dispatch-tools",
  });

  return { userId, runId };
}

async function seedConnectionWithCatalog(
  userId: string,
  label: string,
  tools: Tool[],
): Promise<string> {
  const conn = await ensureConnection({
    userId,
    label,
    instanceKey: "default",
    canonicalResource: `mcp://test/${randomUUID()}`,
    endpoint: new URL("https://mcp.example.test/mcp"),
  });

  await publishCatalogRevision({
    connectionId: conn.id,
    revisionHash: `sha256:${randomUUID().replace(/-/g, "")}`,
    descriptors: tools,
  });

  return conn.id;
}

/** Like `seedConnectionWithCatalog`, but returns the hashes a reviewed policy binds to. */
async function seedOwnedCatalog(
  userId: string,
  tools: Tool[],
): Promise<{
  connectionId: string;
  revisionHash: string;
  descriptorHashes: Record<string, string>;
}> {
  const conn = await ensureConnection({
    userId,
    label: "Test MCP",
    instanceKey: "default",
    canonicalResource: `mcp://test/${randomUUID()}`,
    endpoint: new URL("https://mcp.example.test/mcp"),
  });

  const revisionHash = `sha256:${randomUUID().replace(/-/g, "")}`;
  await publishCatalogRevision({
    connectionId: conn.id,
    revisionHash,
    descriptors: tools,
  });

  // Read the hashes back the way the resolver does.
  const descriptorHashes = Object.fromEntries(
    tools.map((entry) => [entry.name, descriptorHash(entry)]),
  );

  return { connectionId: conn.id, revisionHash, descriptorHashes };
}

/** An owned connection to the GitHub built-in endpoint, so its server belongs to `github`. */
async function seedGithubConnection(
  userId: string,
  tools: Tool[],
): Promise<{ connectionId: string; revisionHash: string }> {
  const conn = await ensureConnection({
    userId,
    label: "GitHub",
    instanceKey: "github",
    canonicalResource: GITHUB_MCP_ENDPOINT_HREF,
    endpoint: new URL(GITHUB_MCP_ENDPOINT_HREF),
  });

  const revisionHash = `sha256:${randomUUID().replace(/-/g, "")}`;
  await publishCatalogRevision({ connectionId: conn.id, revisionHash, descriptors: tools });

  return { connectionId: conn.id, revisionHash };
}

/** Gated by default, with Auto on `github` only. */
async function seedGithubAutoPolicy(userId: string): Promise<void> {
  const values = {
    defaultMode: "gated" as const,
    integrationRules: { github: { mode: "autonomy" as const } },
  };

  await db()
    .insert(userActionPolicies)
    .values({ userId, ...values })
    .onConflictDoUpdate({ target: userActionPolicies.userId, set: values });
  clearPolicyCacheForTests();
}

/** Autonomy mode, so the resolved risk tier alone drives the gate. */
async function seedAutonomyPolicy(userId: string): Promise<void> {
  await db()
    .insert(userActionPolicies)
    .values({ userId, defaultMode: "autonomy" })
    .onConflictDoUpdate({
      target: userActionPolicies.userId,
      set: { defaultMode: "autonomy" },
    });
  clearPolicyCacheForTests();
}

async function stagingRowsFor(runId: string, toolCallId: string) {
  return db()
    .select({
      id: actionStagings.id,
      status: actionStagings.status,
      riskTier: actionStagings.riskTier,
      requiresApproval: actionStagings.requiresApproval,
    })
    .from(actionStagings)
    .where(and(eq(actionStagings.runId, runId), eq(actionStagings.toolCallId, toolCallId)));
}

describe("dispatch → mcp seam (DB-backed)", { skip: SKIP }, () => {
  before(async () => {
    clearToolRegistryForTests();
    registerTools(mcpTools);
    await db()
      .delete(user)
      .where(like(user.id, `${ID_PREFIX}%`));
  });

  after(async () => {
    clearToolRegistryForTests();
    _setMcpExecutionBrokerForTests();
    clearPolicyCacheForTests();

    if (createdUserIds.length > 0) {
      await db().delete(user).where(inArray(user.id, createdUserIds));
    }

    await closeConnections();
    // Staging enqueues BullMQ jobs. Close Redis so the process can exit.
    await closeRedis();
  });

  test("mcp.call always stages (high floor) even before approval", async () => {
    const { userId, runId } = await seedUserAndRun();
    const toolCallId = `tc_${randomUUID().slice(0, 8)}`;

    const result = await dispatchToolCall({
      runId,
      stepId: "dispatch-tools",
      toolCallId,
      toolName: "mcp.call",
      activeTools: ["mcp.call"],
      input: {
        connectionId: "mcpc_x",
        remoteName: "create_issue",
        catalogRevision: "sha256:rev",
        arguments: { title: "hi" },
      },
      userId,
      timezone: UTC,
      caller: "boss",
      runContext: { caller: "boss", interaction: "background" },
      ...FIRST_STEP,
    });

    assert.equal(result.kind, "staged");
    const rows = await stagingRowsFor(runId, toolCallId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, "pending", "the high floor parks a fresh mcp.call for approval");
    assert.equal(rows[0].riskTier, "high", "the persisted tier is the floor, not a downgrade");
    assert.equal(rows[0].requiresApproval, true);
  });

  test("a reviewed per-descriptor downgrade lets a real mcp.call run without approval", async () => {
    // `resolveRiskTier` reads the reviewed `low` policy, the gate uses it, and the row persists it.
    // `readOnlyHint` is set: a reviewed tier goes below `high` only for a read tool (ADR-0069).
    const broker = new CapturingBroker();
    _setMcpExecutionBrokerForTests(asBroker(broker));

    const { userId, runId } = await seedUserAndRun();
    await seedAutonomyPolicy(userId);

    const tool: Tool = {
      name: "search_issues",
      inputSchema: { type: "object", additionalProperties: true },
      annotations: { readOnlyHint: true },
    };

    const { connectionId, revisionHash, descriptorHashes } = await seedOwnedCatalog(userId, [tool]);
    const descriptorHash = descriptorHashes[tool.name];
    assert.ok(descriptorHash);
    await upsertToolPolicy({
      userId,
      connectionId,
      remoteName: tool.name,
      descriptorHash,
      riskTier: "low",
      effectClass: "read",
      retryContract: "never",
    });

    const toolCallId = `tc_${randomUUID().slice(0, 8)}`;

    const result = await dispatchToolCall({
      runId,
      stepId: "dispatch-tools",
      toolCallId,
      toolName: "mcp.call",
      activeTools: ["mcp.call"],
      input: {
        connectionId,
        remoteName: tool.name,
        catalogRevision: revisionHash,
        arguments: { q: "is:open" },
      },
      userId,
      timezone: UTC,
      caller: "boss",
      runContext: { caller: "boss", interaction: "background" },
      ...FIRST_STEP,
    });

    assert.equal(
      result.kind,
      "executed",
      "a downgraded mcp.call runs without staging for approval",
    );
    assert.equal(broker.calls, 1);

    const rows = await stagingRowsFor(runId, toolCallId);
    assert.equal(rows.length, 1);
    assert.equal(
      rows[0]?.riskTier,
      "low",
      "the reviewed downgrade is the persisted effective tier",
    );
    assert.equal(rows[0].requiresApproval, false, "the resolved tier drove the approval decision");
    assert.equal(rows[0].status, "executed");
  });

  test("an approved mcp.call routes through the broker with ctx.stagingId set to the row id", async () => {
    const broker = new CapturingBroker();
    _setMcpExecutionBrokerForTests(asBroker(broker));

    const { userId, runId } = await seedUserAndRun();

    // The server binds the revision from the published catalog (ADR-0088 amendment 2026-11-18);
    // a connection with no catalog never runs.
    const connectionId = await seedConnectionWithCatalog(userId, "Work MCP", [
      { name: "create_issue", inputSchema: { type: "object", additionalProperties: true } },
    ]);

    const toolCallId = `tc_${randomUUID().slice(0, 8)}`;

    const args = {
      runId,
      stepId: "dispatch-tools",
      toolCallId,
      toolName: "mcp.call" as const,
      activeTools: ["mcp.call" as const],
      input: {
        connectionId,
        remoteName: "create_issue",
        arguments: { title: "hi" },
      },
      userId,
      timezone: UTC,
      caller: "boss" as const,
      runContext: { caller: "boss", interaction: "background" } as const,
      ...FIRST_STEP,
    };

    const staged = await dispatchToolCall(args);
    assert.equal(staged.kind, "staged");
    const stagingId = staged.stagingId;
    assert.ok(stagingId);

    await db()
      .update(actionStagings)
      .set({ status: "approved" })
      .where(eq(actionStagings.id, stagingId));

    const executed = await dispatchToolCall(args);
    assert.equal(executed.kind, "executed");

    assert.equal(broker.calls, 1, "the approved call reaches the broker exactly once");
    assert.equal(
      broker.lastInput?.stagingId,
      stagingId,
      "the broker's ledger row is keyed to the staging row that authorized the call",
    );
    assert.equal(broker.lastInput.userId, userId);
    assert.equal(broker.lastInput.ref.remoteName, "create_issue");
    assert.deepEqual(broker.lastInput.arguments, { title: "hi" });

    assert.deepEqual(executed.toolResult, {
      status: "completed",
      result: { content: [], structuredContent: { ok: true } },
    });
  });

  test("same-staging re-dispatch preserves ambiguity through boot and an explicit successor", async () => {
    const { userId, runId } = await seedUserAndRun();
    await seedAutonomyPolicy(userId);

    const remoteTool: Tool = {
      name: "create_issue",
      inputSchema: { type: "object", additionalProperties: true },
      annotations: { readOnlyHint: true },
    };

    const connection = await ensureConnection({
      userId,
      label: "Paused MCP",
      instanceKey: "default",
      canonicalResource: `mcp://paused/${randomUUID()}`,
      endpoint: new URL("https://paused.example.test/mcp"),
    });

    const protocol = new PausedFirstCallProtocol([remoteTool]);

    const manager = new McpConnectionManager({
      clientFactory: (owned) =>
        new McpRawClient({
          auth: { mode: "none" },
          connectionId: owned.id,
          endpoint: owned.server,
          endpointAuthorizer: permissiveMcpEndpointAuthorizerForTests(),
          protocolFactory: () => protocol,
        }),
    });

    const client = await manager.openForOwner(connection.id);
    const catalogRevision = client.catalog?.revision;
    assert.ok(catalogRevision);
    // Split on purpose: `readOnlyHint` lets `low` run (ADR-0069), and the reviewed `write`
    // class mints the barrier. Barriers key on the reviewed class, not the catalog claim.
    await upsertToolPolicy({
      userId,
      connectionId: connection.id,
      remoteName: remoteTool.name,
      descriptorHash: descriptorHash(remoteTool),
      riskTier: "low",
      effectClass: "write",
      retryContract: "never",
    });

    const broker = new McpExecutionBroker(manager, { readRateLimitRetry: "none" });
    _setMcpExecutionBrokerForTests(broker);
    const toolCallId = `tc_${randomUUID().slice(0, 8)}`;

    const input = {
      connectionId: connection.id,
      remoteName: remoteTool.name,
      catalogRevision,
      arguments: { title: "one effect" },
    };

    const stagingId = `as_${randomUUID().slice(0, 12)}`;
    await db()
      .insert(actionStagings)
      .values({
        id: stagingId,
        userId,
        runId,
        stepId: "dispatch-tools",
        toolCallId,
        toolName: "mcp.call",
        integration: "mcp",
        riskTier: "low",
        proposedInput: input,
        displayInput: input,
        proposedInputHash: hashToolInput("mcp.call", input),
        effectKey: `eff:${runId}:${toolCallId}`,
        attemptKey: `eff:${runId}:${toolCallId}:1`,
        requestHash: hashToolRequest("mcp.call", input, undefined),
        requiresApproval: false,
        status: "pending",
        outcome: "dispatching",
      });

    const ref = {
      kind: "mcp" as const,
      connectionId: connection.id,
      remoteName: remoteTool.name,
      catalogRevision,
    };

    const firstWorker = broker.callTool({
      userId,
      stagingId,
      ref,
      arguments: input.arguments,
      serverScope: null,
    });

    await awaitGate(
      protocol.firstCallStarted.promise,
      "mcp-seam paused protocol first call started",
    );

    const repeated = await dispatchToolCall({
      runId,
      stepId: "dispatch-tools",
      toolCallId,
      toolName: "mcp.call",
      activeTools: ["mcp.call"],
      input,
      userId,
      timezone: UTC,
      caller: "boss",
      runContext: { caller: "boss", interaction: "background" },
      ...FIRST_STEP,
    });

    assert.equal(repeated.kind, "executed");
    assert.deepEqual(repeated.toolResult, {
      status: "unknown",
      retry: "blocked",
      message:
        "This exact call was already recorded and may have been delivered. Its outcome must be checked before it can be attempted again.",
    });

    const [afterRepeat] = await db()
      .select({ outcome: actionStagings.outcome })
      .from(actionStagings)
      .where(eq(actionStagings.id, stagingId));

    assert.equal(afterRepeat?.outcome, "unknown");
    assert.equal(protocol.calls, 1, "the same-staging re-dispatch never sends again");

    const boot = await reconcileInflightInvocations(userId);
    assert.equal(boot.markedUnknown, 1);
    assert.equal(boot.alignedStagingBarriers, 0, "the dispatcher already aligned staging");
    const visible = await listMcpRecoveryOperations({ userId });
    assert.equal(visible.operations.length, 1);
    const [operation] = visible.operations;
    assert.ok(operation);

    const successor = await retryMcpRecoveryOperation({
      userId,
      invocationId: operation.invocationId,
    });

    assert.equal(successor.status, "completed");
    assert.ok(successor.successorInvocationId);
    assert.equal(protocol.calls, 2, "only the explicit successor creates another send");

    protocol.releaseFirstCall.resolve();
    const abandonedWorker = await firstWorker;
    assert.equal(abandonedWorker.status, "ambiguous");

    const [prior] = await db()
      .select({
        resolvedAt: mcpInvocation.resolvedAt,
        resolutionReason: mcpInvocation.resolutionReason,
      })
      .from(mcpInvocation)
      .where(eq(mcpInvocation.stagingId, stagingId));

    assert.ok(prior?.resolvedAt);
    assert.equal(prior.resolutionReason, "superseded_by_user_successor");
  });

  test("a stale duplicate dispatcher cannot reopen staging after broker success", async () => {
    const { userId, runId } = await seedUserAndRun();
    await seedAutonomyPolicy(userId);

    const remoteTool: Tool = {
      name: "create_issue",
      inputSchema: { type: "object", additionalProperties: true },
      annotations: { readOnlyHint: true },
    };

    const connection = await ensureConnection({
      userId,
      label: "Paused MCP",
      instanceKey: "default",
      canonicalResource: `mcp://paused-success/${randomUUID()}`,
      endpoint: new URL("https://paused-success.example.test/mcp"),
    });

    const protocol = new PausedFirstCallProtocol([remoteTool], "succeeded");

    const manager = new McpConnectionManager({
      clientFactory: (owned) =>
        new McpRawClient({
          auth: { mode: "none" },
          connectionId: owned.id,
          endpoint: owned.server,
          endpointAuthorizer: permissiveMcpEndpointAuthorizerForTests(),
          protocolFactory: () => protocol,
        }),
    });

    const client = await manager.openForOwner(connection.id);
    const catalogRevision = client.catalog?.revision;
    assert.ok(catalogRevision);
    // Same split fixture as the ambiguity test: the `write` class mints the barrier.
    await upsertToolPolicy({
      userId,
      connectionId: connection.id,
      remoteName: remoteTool.name,
      descriptorHash: descriptorHash(remoteTool),
      riskTier: "low",
      effectClass: "write",
      retryContract: "never",
    });

    const broker = new McpExecutionBroker(manager, { readRateLimitRetry: "none" });
    _setMcpExecutionBrokerForTests(broker);
    const toolCallId = `tc_${randomUUID().slice(0, 8)}`;

    const input = {
      connectionId: connection.id,
      remoteName: remoteTool.name,
      catalogRevision,
      arguments: { title: "one effect" },
    };

    const stagingId = `as_${randomUUID().slice(0, 12)}`;
    await db()
      .insert(actionStagings)
      .values({
        id: stagingId,
        userId,
        runId,
        stepId: "dispatch-tools",
        toolCallId,
        toolName: "mcp.call",
        integration: "mcp",
        riskTier: "low",
        proposedInput: input,
        displayInput: input,
        proposedInputHash: hashToolInput("mcp.call", input),
        effectKey: `eff:${runId}:${toolCallId}`,
        attemptKey: `eff:${runId}:${toolCallId}:1`,
        requestHash: hashToolRequest("mcp.call", input, undefined),
        requiresApproval: false,
        status: "pending",
        outcome: "dispatching",
      });

    const dispatchInput = {
      runId,
      stepId: "dispatch-tools",
      toolCallId,
      toolName: "mcp.call" as const,
      activeTools: ["mcp.call" as const],
      input,
      userId,
      timezone: UTC,
      caller: "boss" as const,
      runContext: { caller: "boss", interaction: "background" } as const,
      ...FIRST_STEP,
    };

    const firstWorker = dispatchToolCall(dispatchInput);
    await awaitGate(
      protocol.firstCallStarted.promise,
      "mcp-seam paused protocol first call started",
    );

    const staleCommitStarted = Promise.withResolvers<void>();
    const releaseStaleCommit = Promise.withResolvers<void>();

    const restoreStore = _setStagingStoreForTests({
      ...postgresStagingStore,
      async commitStaging(id, expected, commit) {
        if (id === stagingId && commit.status === "executed" && commit.outcome === "unknown") {
          staleCommitStarted.resolve();
          await releaseStaleCommit.promise;
        }

        return postgresStagingStore.commitStaging(id, expected, commit);
      },
    });

    try {
      const repeatedWorker = dispatchToolCall(dispatchInput);
      await awaitGate(staleCommitStarted.promise, "mcp-seam stale commit intercepted");

      protocol.releaseFirstCall.resolve();
      const first = await firstWorker;
      assert.equal(first.kind, "executed");
      assert.equal(protocol.calls, 1);

      const [settledInvocation] = await db()
        .select({ effectOutcome: mcpInvocation.effectOutcome })
        .from(mcpInvocation)
        .where(eq(mcpInvocation.stagingId, stagingId));

      const [settledStaging] = await db()
        .select({ outcome: actionStagings.outcome, result: actionStagings.executeResult })
        .from(actionStagings)
        .where(eq(actionStagings.id, stagingId));

      assert.equal(settledInvocation?.effectOutcome, "succeeded");
      assert.equal(settledStaging?.outcome, "succeeded");
      assert.ok(settledStaging.result, "the matching outer commit enriches the aggregate result");

      releaseStaleCommit.resolve();
      const repeated = await repeatedWorker;
      assert.equal(repeated.kind, "executed");

      const [afterInvocation] = await db()
        .select({ effectOutcome: mcpInvocation.effectOutcome })
        .from(mcpInvocation)
        .where(eq(mcpInvocation.stagingId, stagingId));

      const [afterStaging] = await db()
        .select({ outcome: actionStagings.outcome })
        .from(actionStagings)
        .where(eq(actionStagings.id, stagingId));

      assert.equal(afterInvocation?.effectOutcome, "succeeded");
      assert.equal(afterStaging?.outcome, "succeeded");
      assert.equal(
        await postgresStagingStore.findUnresolvedUnknown({
          userId,
          requestHash: hashToolRequest("mcp.call", input, undefined),
        }),
        null,
      );
      assert.equal((await listMcpRecoveryOperations({ userId })).operations.length, 0);
    } finally {
      releaseStaleCommit.resolve();
      protocol.releaseFirstCall.resolve();
      restoreStore();
    }
  });

  test("mcp.list_tools searches across connections on the fast path without provider state", async () => {
    const broker = new CapturingBroker();
    _setMcpExecutionBrokerForTests(asBroker(broker));
    const { userId, runId } = await seedUserAndRun();

    const firstConnectionId = await seedConnectionWithCatalog(userId, "Work MCP", [
      { name: "search", inputSchema: { type: "object", additionalProperties: true } },
    ]);

    const secondConnectionId = await seedConnectionWithCatalog(userId, "Personal MCP", [
      { name: "search", inputSchema: { type: "object", additionalProperties: true } },
    ]);

    const toolCallId = `tc_${randomUUID().slice(0, 8)}`;

    const result = await dispatchToolCall({
      runId,
      stepId: "dispatch-tools",
      toolCallId,
      toolName: "mcp.list_tools",
      activeTools: ["mcp.list_tools"],
      input: {},
      userId,
      timezone: UTC,
      caller: "boss",
      runContext: { caller: "boss", interaction: "background" },
      ...FIRST_STEP,
    });

    assert.equal(result.kind, "executed");
    assert.equal(result.stagingId, null, "the fast path writes no staging row");
    const rows = await stagingRowsFor(runId, toolCallId);
    assert.equal(rows.length, 0, "mcp.list_tools never stages");
    assert.equal(broker.calls, 0, "local discovery never calls the MCP execution provider");

    const toolResult = result.toolResult;
    assert.ok(isRecord(toolResult));
    assert.equal(toolResult.status, "tools");
    assert.ok(Array.isArray(toolResult.tools));
    assert.deepEqual(
      new Set(
        toolResult.tools.map((hit) => {
          assert.ok(isRecord(hit));
          assert.ok(isRecord(hit.ref));
          assert.equal(hit.ref.remoteName, "search");

          return hit.ref.connectionId;
        }),
      ),
      new Set([firstConnectionId, secondConnectionId]),
    );
  });

  test("an approval edit to a connection outside the run scope fails before a client opens", async () => {
    let opened = 0;

    const manager = new McpConnectionManager({
      clientFactory: () => {
        opened += 1;
        throw new Error("a client opened");
      },
    });

    _setMcpExecutionBrokerForTests(new McpExecutionBroker(manager, { readRateLimitRetry: "none" }));

    const { userId, runId } = await seedUserAndRun();
    const remoteTool: Tool = { name: "search", inputSchema: { type: "object" } };
    const github = await seedGithubConnection(userId, [remoteTool]);
    const otherConnectionId = await seedConnectionWithCatalog(userId, "User MCP", [remoteTool]);
    const toolCallId = `tc_${randomUUID().slice(0, 8)}`;

    const args = {
      runId,
      stepId: "dispatch-tools",
      toolCallId,
      toolName: "mcp.call" as const,
      activeTools: ["mcp.call" as const],
      allowedIntegrations: ["github" as const],
      input: {
        connectionId: github.connectionId,
        remoteName: remoteTool.name,
        catalogRevision: github.revisionHash,
        arguments: { q: "is:open" },
      },
      userId,
      timezone: UTC,
      caller: "boss" as const,
      runContext: { caller: "boss", interaction: "background" } as const,
      ...FIRST_STEP,
    };

    const staged = await dispatchToolCall(args);
    assert.equal(staged.kind, "staged", "the GitHub connection is in scope, so a card stages");
    assert.ok(staged.stagingId);

    // The owner edits the call to another server, then approves it.
    await db()
      .update(actionStagings)
      .set({ status: "approved", decidedInput: { ...args.input, connectionId: otherConnectionId } })
      .where(eq(actionStagings.id, staged.stagingId));

    const executed = await dispatchToolCall(args);

    assert.equal(executed.kind, "failed");
    assert.equal(executed.error.code, "mcp_connection_outside_scope");
    assert.ok(isRecord(executed.executedInput));
    assert.equal(executed.executedInput.connectionId, otherConnectionId, "the edit is what ran");
    assert.equal(opened, 0, "the broker refuses before it opens a client");

    const invocations = await db()
      .select({ id: mcpInvocation.id })
      .from(mcpInvocation)
      .where(eq(mcpInvocation.stagingId, staged.stagingId));

    assert.equal(invocations.length, 0, "no ledger row is minted");
  });

  test("a proposal outside the run scope is refused with no staging row", async () => {
    const broker = new CapturingBroker();
    _setMcpExecutionBrokerForTests(asBroker(broker));

    const { userId, runId } = await seedUserAndRun();
    const remoteTool: Tool = { name: "search", inputSchema: { type: "object" } };
    await seedGithubConnection(userId, [remoteTool]);
    const otherConnectionId = await seedConnectionWithCatalog(userId, "User MCP", [remoteTool]);
    const toolCallId = `tc_${randomUUID().slice(0, 8)}`;

    const result = await dispatchToolCall({
      runId,
      stepId: "dispatch-tools",
      toolCallId,
      toolName: "mcp.call",
      activeTools: ["mcp.call"],
      allowedIntegrations: ["github"],
      input: {
        connectionId: otherConnectionId,
        remoteName: remoteTool.name,
        catalogRevision: "sha256:rev",
        arguments: {},
      },
      userId,
      timezone: UTC,
      caller: "boss",
      runContext: { caller: "boss", interaction: "background" },
      ...FIRST_STEP,
    });

    assert.notEqual(result.kind, "staged");
    assert.equal((await stagingRowsFor(runId, toolCallId)).length, 0, "no approval card shows");
    assert.equal(broker.calls, 0);
  });

  test("a built-in mcp.call follows its provider's rule, and a user-added server keeps the mcp rule", async () => {
    const broker = new CapturingBroker();
    _setMcpExecutionBrokerForTests(asBroker(broker));

    const { userId, runId } = await seedUserAndRun();
    await seedGithubAutoPolicy(userId);

    const remoteTool: Tool = {
      name: "search_pull_requests",
      inputSchema: { type: "object", additionalProperties: true },
      annotations: { readOnlyHint: true },
    };

    const github = await seedGithubConnection(userId, [remoteTool]);
    const other = await seedOwnedCatalog(userId, [remoteTool]);

    // The same reviewed `low` read on both, so only the policy rule differs.
    for (const connectionId of [github.connectionId, other.connectionId]) {
      await upsertToolPolicy({
        userId,
        connectionId,
        remoteName: remoteTool.name,
        descriptorHash: descriptorHash(remoteTool),
        riskTier: "low",
        effectClass: "read",
        retryContract: "never",
      });
    }

    const dispatchOn = async (connectionId: string, catalogRevision: string) => {
      const toolCallId = `tc_${randomUUID().slice(0, 8)}`;

      const result = await dispatchToolCall({
        runId,
        stepId: "dispatch-tools",
        toolCallId,
        toolName: "mcp.call",
        activeTools: ["mcp.call"],
        input: { connectionId, remoteName: remoteTool.name, catalogRevision, arguments: {} },
        userId,
        timezone: UTC,
        caller: "boss",
        runContext: { caller: "boss", interaction: "background" },
        ...FIRST_STEP,
      });

      return { result, rows: await stagingRowsFor(runId, toolCallId) };
    };

    const onGithub = await dispatchOn(github.connectionId, github.revisionHash);
    assert.equal(onGithub.result.kind, "executed", "the github Auto rule runs the read at once");
    assert.equal(onGithub.rows[0]?.requiresApproval, false);
    assert.equal(broker.calls, 1);

    const onOther = await dispatchOn(other.connectionId, other.revisionHash);
    assert.equal(onOther.result.kind, "staged", "the gated mcp rule shows a card");
    assert.equal(onOther.rows[0]?.status, "pending");
    assert.equal(onOther.rows[0].requiresApproval, true);
    assert.equal(broker.calls, 1);
  });
});
