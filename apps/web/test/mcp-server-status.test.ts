import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mcpConnectionPresentation } from "../src/routes/-integrations/mcp-server-status";

/** The fields that a server before 2026-12-12 omitted, at the values the list read fills in. */
const NO_REPAIR_FACTS = { repair: "reconnect" as const, refusedTools: [] };

describe("MCP connection status presentation", () => {
  test("renders every durable connection state", () => {
    assert.equal(
      mcpConnectionPresentation({
        status: "ready",
        lastError: null,
        readEndpointFault: null,
        ...NO_REPAIR_FACTS,
      }).statusText,
      "Connected",
    );
    assert.equal(
      mcpConnectionPresentation({
        status: "connecting",
        lastError: null,
        readEndpointFault: null,
        ...NO_REPAIR_FACTS,
      }).statusText,
      "Connecting…",
    );
    assert.equal(
      mcpConnectionPresentation({
        status: "disconnected",
        lastError: null,
        readEndpointFault: null,
        ...NO_REPAIR_FACTS,
      }).statusText,
      "Disconnected",
    );
    assert.equal(
      mcpConnectionPresentation({
        status: "stale",
        lastError: null,
        readEndpointFault: null,
        ...NO_REPAIR_FACTS,
      }).statusText,
      "Refreshing the tool catalog…",
    );
    assert.equal(
      mcpConnectionPresentation({
        status: "auth_required",
        lastError: "Grant repo access",
        readEndpointFault: null,
        ...NO_REPAIR_FACTS,
      }).statusText,
      "Grant repo access",
    );
    assert.equal(
      mcpConnectionPresentation({
        status: "failed",
        lastError: "Server unavailable",
        readEndpointFault: null,
        ...NO_REPAIR_FACTS,
      }).statusText,
      "Server unavailable",
    );
  });
});
