import type { FactHandler } from "@alfred/contracts";
import type { ApprovedMcpHealthEvent } from "./events";
import type { ObjectStateDelta } from "./store";

/**
 * The handler version of each fact of this reducer (ADR-0141 decision 1). Increase the version when
 * the same input gives a different fact.
 */
export const MCP_STATE_REDUCER = {
  name: "mcp-object-state",
  version: 1,
} as const satisfies FactHandler;

/** One object kind for every approved MCP connection. */
export const MCP_APPROVED_HEALTH_KIND = "connection_health";

/** Exact keys only. */
export const MCP_APPROVED_HEALTH_KEY_KIND = "approved_loop_key";

/**
 * Reducer for owner-reviewed MCP health reads. The caller already mapped the remote token to a
 * canonical state. The branded id, title and url reject a raw string in the fold input;
 * review owns the cast-free mints.
 */
export function reduceMcpEvent({ payload }: ApprovedMcpHealthEvent): ObjectStateDelta[] {
  return [
    {
      // No thing key: these rows stay as they are until ADR-0122 slice 4 (ADR-0141 decision 11).
      thing: null,
      kind: MCP_APPROVED_HEALTH_KIND,
      externalId: payload.externalId,
      nativeState: payload.state,
      closureSource: "verified_pull",
      title: payload.title ?? undefined,
      url: payload.url ?? undefined,
      keys: [{ keyKind: MCP_APPROVED_HEALTH_KEY_KIND, keyValue: payload.externalId }],
    },
  ];
}
