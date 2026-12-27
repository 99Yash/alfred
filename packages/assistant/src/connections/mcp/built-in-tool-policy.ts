/**
 * Code-owned `mcp_tool_policy` entries for built-in read tools (ADR-0096 amendment, 2026-11-13).
 * An entry binds one remote tool to one descriptor hash and grants the `low` tier, the `read`
 * effect class, and the `ordinary` read class (ADR-0130 decision 1). A changed descriptor misses
 * its entry, so the tool goes back to the `high` floor and the effectful ledger path, or for a
 * read-only endpoint to no class, so it asks under `gated` (fail closed, ADR-0136 decision 5).
 * The gate also needs the published `readOnlyHint`.
 * An owner review of the tool, under any hash, wins over the entry (ADR-0096 sub-decisions 1, 2).
 * The pins live in `built-in-tool-pins.ts`. `pnpm --filter @alfred/assistant mcp:policy-drift`
 * lists the drift, and `--write` refreshes the pins for a review of the diff.
 */

import type {
  McpEffectClass,
  McpRetryContract,
  ToolOutputKind,
  ToolReadClass,
  ToolRiskTier,
} from "@alfred/contracts";
import { builtInHasReadEndpoint, builtInProviderForEndpoint } from "./built-ins";
import { BUILT_IN_READ_TOOL_PINS, type BuiltInReadToolPins } from "./built-in-tool-pins";
import type { BuiltInProvider } from "./built-ins";

/** The fields of an `mcp_tool_policy` row that a code-owned entry sets. */
export interface BuiltInToolPolicy {
  readonly riskTier: ToolRiskTier;
  readonly effectClass: McpEffectClass;
  readonly retryContract: McpRetryContract;
  /** Alfred's declaration of the output (ADR-0124 amendment 2026-11-18). */
  readonly outputKind: ToolOutputKind;
}

/**
 * Every entry is a read. `low` is the tier of the ADR-0096 structural branch. `low` alone is not
 * approval-free: under `gated` the read class decides (ADR-0130 decision 1). A read skips the
 * ambiguity barrier, so the retry contract is not read; `never` is the row default.
 */
const BUILT_IN_READ_POLICY: BuiltInToolPolicy = {
  riskTier: "low",
  effectClass: "read",
  retryContract: "never",
  outputKind: "structured",
};

/**
 * The reads whose output is file content, not structured data, for a pin or a read-only resource.
 * Drive's `download_file_content` returns the bytes as base64 text, so no result block shows it.
 * Linear's `extract_images` returns images, and its `get_attachment` fetches the file by default.
 */
const BUILT_IN_BINARY_READS: ReadonlyMap<BuiltInProvider, readonly string[]> = new Map<
  BuiltInProvider,
  readonly string[]
>([
  ["drive", ["download_file_content"]],
  ["linear", ["extract_images", "get_attachment"]],
]);

/**
 * One tool of a stored revision, as the code-owned policy reads it. `readOnlyResource` is
 * `builtInReadOnlyResourceTool` for the tool: the endpoint, or the route that the revision records.
 */
export interface BuiltInToolRef {
  readonly endpointUrl: string;
  readonly remoteName: string;
  readonly descriptorHash: string;
  readonly readOnlyResource: boolean;
}

function isBinaryRead(provider: BuiltInProvider, remoteName: string): boolean {
  return BUILT_IN_BINARY_READS.get(provider)?.includes(remoteName) ?? false;
}

/**
 * The reads of a built-in that can return a secret (ADR-0130 decision 1), by name under any
 * descriptor. Such a read is `secret` even with a pin, and the drift tool never pins it.
 * GitHub's `run_secret_scanning` returns the secrets that it finds.
 */
export const BUILT_IN_SECRET_READS: ReadonlyMap<BuiltInProvider, readonly string[]> = new Map<
  BuiltInProvider,
  readonly string[]
>([["github", ["run_secret_scanning"]]]);

/**
 * The reads of a built-in that send their arguments past its server (ADR-0136 decision 5), by name
 * under any descriptor. Such a read has no class even with a pin, so it asks under `gated`, and
 * the drift tool never pins it. Linear's `extract_images` fetches the image URLs in the Markdown
 * that the caller supplies, and its `get_attachment` fetches a file.
 * Sentry's `search_issues` can send a query that Sentry rejects to an external model, which
 * suggests a fix. The public source shows this path when the server has a model provider, and it has
 * a provider setting for the hosted server. The live setting is not confirmed, so the tool stays out.
 */
export const BUILT_IN_EGRESS_READS: ReadonlyMap<BuiltInProvider, readonly string[]> = new Map<
  BuiltInProvider,
  readonly string[]
>([
  ["linear", ["extract_images", "get_attachment"]],
  ["sentry", ["search_issues"]],
]);

/**
 * The only reads that code may pin on a built-in with a wide read-write catalog. Such a server
 * marks reads that return secrets as read-only (Railway's `list-variables` and
 * `get-bucket-credentials`), and it adds tools often. So a tool that is not here is never pinned,
 * and a new tool waits for a review of its name. The names give the state of the owner's services:
 * no variable values, credentials, raw logs, file content, or transcripts. The list limits code
 * pins only: an owner review of an exact descriptor can still confirm another read (ADR-0130 (a)).
 */
const BUILT_IN_REVIEWED_READS: ReadonlyMap<BuiltInProvider, readonly string[]> = new Map<
  BuiltInProvider,
  readonly string[]
>([
  [
    "railway",
    [
      "describe-environment",
      "domain-status",
      "environment-status",
      "get-bill",
      "get-deployment-diagnosis",
      "get-support-thread",
      "list-deployments",
      "list-domains",
      "list-monitors",
      "list-projects",
      "list-services",
      "list-support-threads",
      "list-workspaces",
    ],
  ],
  [
    "sentry",
    [
      "find_alert_rules",
      "find_monitors",
      "find_organizations",
      "find_projects",
      "find_releases",
      "find_uptime_monitors",
      "get_issue_activity",
      "get_issue_details",
      "get_monitor_details",
      "get_release_details",
      "get_uptime_monitor_details",
    ],
  ],
]);

/** The read pins of one built-in, or `undefined` when it has none. */
export function builtInReadToolPinsOf(
  provider: BuiltInProvider,
): Readonly<Record<string, string>> | undefined {
  const pins: BuiltInReadToolPins = BUILT_IN_READ_TOOL_PINS;

  return pins[provider];
}

/**
 * Whether code may pin one tool of a built-in, under any descriptor (ADR-0136 decision 5). The
 * gate and the drift tool both ask this, so a new restriction reaches both. A name in
 * `BUILT_IN_SECRET_READS` or `BUILT_IN_EGRESS_READS` is never pinned. A built-in with an entry in
 * `BUILT_IN_REVIEWED_READS` pins only the names there. A built-in with a read endpoint pins only a
 * tool that its revision routes to that endpoint (Linear, ADR-0130 decision 9): a read that has no
 * card and no owner review always lands on the read-only resource.
 */
export function builtInPinnable(tool: Omit<BuiltInToolRef, "descriptorHash">): boolean {
  const provider = builtInProviderForEndpoint(tool.endpointUrl);

  if (provider === undefined) return false;

  if (BUILT_IN_SECRET_READS.get(provider)?.includes(tool.remoteName)) return false;

  if (BUILT_IN_EGRESS_READS.get(provider)?.includes(tool.remoteName)) return false;

  const reviewed = BUILT_IN_REVIEWED_READS.get(provider);

  if (reviewed !== undefined && !reviewed.includes(tool.remoteName)) return false;

  return !builtInHasReadEndpoint(tool.endpointUrl) || tool.readOnlyResource;
}

/**
 * The entry for one exact descriptor of a built-in, or `undefined` for any doubt. A tool that
 * code may not pin has no entry, even when a stale pin names it.
 */
export function builtInToolPolicy(tool: BuiltInToolRef): BuiltInToolPolicy | undefined {
  const { remoteName, descriptorHash } = tool;
  const provider = builtInProviderForEndpoint(tool.endpointUrl);

  if (provider === undefined || !builtInPinnable(tool)) return undefined;
  const pins = builtInReadToolPinsOf(provider);

  // `Object.hasOwn`: a remote name like `__proto__` must not read the prototype.
  if (pins === undefined || !Object.hasOwn(pins, remoteName)) return undefined;

  if (pins[remoteName] !== descriptorHash) return undefined;

  return isBinaryRead(provider, remoteName)
    ? { ...BUILT_IN_READ_POLICY, outputKind: "binary" }
    : BUILT_IN_READ_POLICY;
}

/**
 * Alfred's declaration of a built-in tool's output, or `undefined` when it has none. A pinned
 * descriptor carries it in its entry. A tool of a read-only built-in endpoint (GitHub) is
 * structured: a binary block in its response fails by name at the script's read boundary.
 */
export function builtInOutputKind(tool: BuiltInToolRef): ToolOutputKind | undefined {
  const entry = builtInToolPolicy(tool);

  if (entry !== undefined) return entry.outputKind;

  if (!tool.readOnlyResource) return undefined;
  const provider = builtInProviderForEndpoint(tool.endpointUrl);

  return provider !== undefined && isBinaryRead(provider, tool.remoteName)
    ? "binary"
    : "structured";
}

/**
 * Whether code owns the class and the output of one exact descriptor (ADR-0130 amendment (a)):
 * a code pin of the descriptor, or a built-in read-only endpoint. An owner review of such a read
 * still decides the effect, but its class and its output have no effect.
 */
export function codeOwnsReadClass(tool: BuiltInToolRef): boolean {
  return builtInToolPolicy(tool) !== undefined || tool.readOnlyResource;
}

/**
 * The read class of one exact descriptor of a built-in (ADR-0130 decision 1), or `undefined`
 * when no code classifies it. A name in `BUILT_IN_SECRET_READS` is `secret`. A pinned descriptor
 * is `ordinary`, because a pin is code's review of that exact descriptor (`builtInToolPolicy`).
 * Any other descriptor has no class and asks under `gated`: an egress read, a tool off the read
 * route, and a new or drifted tool that waits for its pin (ADR-0136 decision 5). A user-added
 * server has no class. The class matters only for a confirmed read.
 */
export function builtInReadClass(tool: BuiltInToolRef): ToolReadClass | undefined {
  const provider = builtInProviderForEndpoint(tool.endpointUrl);

  if (provider === undefined) return undefined;

  if (BUILT_IN_SECRET_READS.get(provider)?.includes(tool.remoteName)) return "secret";

  return builtInToolPolicy(tool) === undefined ? undefined : "ordinary";
}
