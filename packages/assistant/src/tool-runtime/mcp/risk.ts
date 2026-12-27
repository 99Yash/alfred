/**
 * Effective risk tier for `mcp.call` at the dispatch gate.
 * `mcp.call` defaults to `high`. A reviewed policy (ADR-0069), a code-owned built-in entry, or
 * a read-only built-in resource (ADR-0096) can lower it. Any doubt keeps `high`.
 * Reads the persisted catalog in one joined query; runs on every call.
 */

import { isToolRiskTier, type ToolRiskTier } from "@alfred/contracts";
import type { PolicyTarget } from "@alfred/assistant/action-policies";
import { NOT_A_CONFIRMED_READ, type ReadFacts } from "../read-route";
import {
  isReadOnlyMcpToolIdentity,
  mcpReadFacts,
  resolveCurrentMcpToolIdentities,
  resolveMcpToolIdentity,
  type McpToolIdentityResolution,
  type ResolveMcpToolIdentityInput,
} from "./invocations";

/** The tier when no downgrade applies. */
export const MCP_CALL_RISK_FLOOR: ToolRiskTier = "high";

/**
 * Tier for a structural read-only downgrade (ADR-0096). `low` is not approval-free by itself:
 * under `gated`, the read class decides (ADR-0130 decision 1).
 * Not `no_risk`: the server, not Alfred, wrote the schema the model fills.
 */
export const MCP_READ_ONLY_STRUCTURAL_TIER: ToolRiskTier = "low";

/** What search needs to quote the route of one connected hit (ADR-0124 amendment 2026-11-18). */
export interface McpCallRouteFacts {
  riskTier: ToolRiskTier;
  facts: ReadFacts;
  /** The rule that governs the call (`policyTargetOf`). */
  policyTarget: PolicyTarget;
  /** See {@link mcpDescriptorConfirmed}. */
  descriptorConfirmed: boolean;
}

/**
 * The rule that governs a call on one resolved tool: the server's provider (else `mcp`), and the
 * server tool at its exact descriptor, whose own rule beats the integration mode (ADR-0130
 * amendment (c)). `undefined` for an unresolved tool: no descriptor, so no rule on it applies.
 */
function policyTargetOf(
  identity: McpToolIdentityResolution,
  remoteName: string,
): PolicyTarget | undefined {
  if (identity.status !== "resolved") return undefined;

  return {
    integration: identity.policyIntegration,
    serverTool: {
      connectionId: identity.connection.id,
      remoteName,
      descriptorHash: identity.descriptorHash,
    },
  };
}

/**
 * The tier, the read facts, and the policy rule of one selected tool, from one identity read.
 * So the three cannot come from different catalog or policy states, and search makes no
 * second query for the connection.
 */
export async function resolveMcpCallRouteFacts(
  input: ResolveMcpToolIdentityInput,
): Promise<McpCallRouteFacts> {
  return routeFactsOf(await resolveMcpToolIdentity(input), input.remoteName);
}

/** The route facts of each tool in the current catalogs of the owned connections, from one read. */
export async function resolveCurrentMcpRouteFacts(input: {
  userId: string;
  connectionIds: readonly string[];
}): Promise<{ connectionId: string; facts: McpCallRouteFacts }[]> {
  const tools = await resolveCurrentMcpToolIdentities(input);

  return tools.map(({ remoteName, identity }) => ({
    connectionId: identity.connection.id,
    facts: routeFactsOf(identity, remoteName),
  }));
}

function routeFactsOf(identity: McpToolIdentityResolution, remoteName: string): McpCallRouteFacts {
  return {
    riskTier: effectiveMcpRiskTier(identity),
    facts: mcpReadFacts(identity),
    policyTarget: policyTargetOf(identity, remoteName) ?? { integration: "mcp" },
    descriptorConfirmed: mcpDescriptorConfirmed(identity),
  };
}

/**
 * What dispatch decides one `mcp.call` proposal from (ADR-0088 amendment 2026-11-18): the tier,
 * the read facts, and the read claim of the Google write refusal. All three come from one identity
 * read at the revision that the server bound to the proposal, so no two of them can read different
 * catalogs.
 */
export interface McpCallProposalFacts {
  riskTier: ToolRiskTier;
  facts: ReadFacts;
  /** The descriptor asserts `readOnlyHint`, and no review says otherwise. Not an approval input. */
  readOnly: boolean;
  /**
   * The bound revision is no longer the connection's current one. The tier is already the floor;
   * a Code Mode read uses this to name the failure (ADR-0116 amendment 2026-11-18).
   */
  stale: boolean;
  /** The rule that governs the call, from the same identity. `undefined`: the tool did not resolve. */
  policyTarget: PolicyTarget | undefined;
  /** See {@link mcpDescriptorConfirmed}. */
  descriptorConfirmed: boolean;
}

/**
 * Resolve the proposal facts at the bound revision. No revision (the connection had no published
 * catalog when the server bound the call) keeps the `high` floor and confirms no read.
 */
export async function resolveMcpCallProposalFacts(input: {
  userId: string;
  connectionId: string;
  remoteName: string;
  catalogRevision: string | undefined;
}): Promise<McpCallProposalFacts> {
  const { catalogRevision } = input;

  if (catalogRevision === undefined) {
    return {
      riskTier: MCP_CALL_RISK_FLOOR,
      facts: NOT_A_CONFIRMED_READ,
      readOnly: false,
      stale: false,
      policyTarget: undefined,
      descriptorConfirmed: false,
    };
  }

  const identity = await resolveMcpToolIdentity({ ...input, catalogRevision });

  return {
    riskTier: effectiveMcpRiskTier(identity),
    facts: mcpReadFacts(identity),
    readOnly: identity.status === "resolved" && isReadOnlyMcpToolIdentity(identity),
    stale: identity.status === "unresolved" && identity.reason === "revision_stale",
    policyTarget: policyTargetOf(identity, input.remoteName),
    descriptorConfirmed: mcpDescriptorConfirmed(identity),
  };
}

/**
 * Whether an authority confirmed this exact descriptor (ADR-0136 decision 3): the owner's review
 * of it, a code pin, or a read-only built-in resource with a published `readOnlyHint` (ADR-0096).
 * A review of an earlier descriptor confirms nothing, because the server changed the tool after
 * the owner's review. The ladder follows `effectiveMcpRiskTier`, but it asks a different
 * question: who vouches for the descriptor, not whether the call is a read. So a review or a code
 * pin confirms a write too, and the write keeps its `high` tier, which Full Autonomy waives. Full Autonomy does not waive a card on an unconfirmed descriptor, because
 * the server's own text reaches the model and can steer the call.
 */
function mcpDescriptorConfirmed(identity: McpToolIdentityResolution): boolean {
  if (identity.status !== "resolved") return false;

  if (identity.policy !== undefined) return true;

  if (identity.reviewed) return false;

  if (identity.codePolicy !== undefined) return true;

  return identity.readOnlyResource && identity.readOnly;
}

/**
 * The tier a resolved identity grants. Recovery reuses it so a successor cannot
 * carry a tier the gate would refuse. Precedence: reviewed policy, then drifted
 * review (floor), then the code-owned entry, then structural read-only, then the floor.
 */
export function effectiveMcpRiskTier(identity: McpToolIdentityResolution): ToolRiskTier {
  if (identity.status !== "resolved") return MCP_CALL_RISK_FLOOR;

  // `riskTier` is unvalidated `text`. An unknown string must not waive approval.
  if (identity.policy !== undefined) {
    if (!isToolRiskTier(identity.policy.riskTier)) return MCP_CALL_RISK_FLOOR;

    if (identity.policy.riskTier === MCP_CALL_RISK_FLOOR) return MCP_CALL_RISK_FLOOR;

    // A review lowers only a tool that claims `readOnlyHint` (ADR-0069). No fall-through.
    if (!identity.readOnly) return MCP_CALL_RISK_FLOOR;

    return identity.policy.riskTier;
  }

  // Reviewed, then drifted. Do not let the structural branch undo a raised review.
  if (identity.reviewed) return MCP_CALL_RISK_FLOOR;

  // Code pins the exact descriptor (ADR-0096 amendment, 2026-11-13). Like a review, it lowers
  // only a tool that claims `readOnlyHint`: neither the pin nor the hint is enough alone.
  if (identity.codePolicy !== undefined) {
    return identity.readOnly ? identity.codePolicy.riskTier : MCP_CALL_RISK_FLOOR;
  }

  // Both come from durable state: the built-in registry (ADR-0094) and the published descriptor.
  if (identity.readOnlyResource && identity.readOnly) return MCP_READ_ONLY_STRUCTURAL_TIER;

  return MCP_CALL_RISK_FLOOR;
}
