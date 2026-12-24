import {
  canonicalizeGithubPullRequestUrl,
  DAY_SHAPE_TITLE_MAX,
  parseGithubPullRequestUrl,
  type DayShape,
  type SourceAccount,
  type SourceIdentity,
} from "@alfred/contracts";
import { logger } from "@alfred/logging";
import {
  builtInProviderForEndpoint,
  getMcpConnectionManager,
  type GITHUB_MCP_CODE_CALLED_TOOLS,
  listOwnedConnections,
  mcpServerSource,
  parseMcpToolResult,
} from "../mcp";
import {
  type DeliveryInstant,
  deliveryInstantNow,
  GITHUB_MERGED_PULL_READ_EVENT_TYPE,
  objectStateStore,
  type GithubMergedPullReadEvent,
} from "../object-state";
import { z } from "zod";
import type {
  GithubMergedPullRequest,
  GithubMergedRead,
  GithubMergedReadOutcome,
} from "./github-merged-read";

/**
 * A completed read also names the source and the account of the connection that read it, for the
 * fold.
 */
type GithubMergedReadAttempt =
  | Exclude<GithubMergedReadOutcome, { status: "completed" }>
  | {
      status: "completed";
      read: GithubMergedRead;
      source: SourceIdentity | null;
      account: SourceAccount;
      /** The instant just before the search went out. */
      readAt: DeliveryInstant;
    };

/**
 * A date-time value for a GitHub search date qualifier (`merged:`, `created:`, `closed:`).
 * GitHub documents the `+00:00` offset form, not a `Z` suffix (ADR-0068), and the
 * `merged:` range has second precision, so the milliseconds are dropped.
 */
function githubSearchDateTime(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

/**
 * GitHub's half of the verified pull (ADR-0062 amendment 2026-10-27). Webhooks stay the only row
 * creator. At gather time, one search over the ready GitHub MCP connection reads the user's merged
 * pull requests in the window.
 * - A merge folds into an existing row only through its `pull_request_url` key.
 * - Every merge, with or without a row, feeds the brief's `shipped` list from the read.
 * Not in `VERIFIED_PULLS`: that driver reads one deployment target per trigger mail, and this read
 * has no trigger. The read calls the connection manager directly, as Railway's reads do, so it
 * bypasses the broker and the `mcp_invocation` ledger; the amendment records that carve-out.
 */

/** Bounds prepare + call. The client's own request timeout (`MCP_DEFAULT_REQUEST_TIMEOUT_MS`) fires first for the call. */
const GITHUB_MERGED_READ_TIMEOUT_MS = 60_000;

/**
 * The tool has no output schema, so the result is one text block of JSON. `fields` leaves out the
 * body, so one page stays small.
 */
const SEARCH_PAGE_SIZE = 8;

const SEARCH_FIELDS = ["number", "title", "html_url", "pull_request"] as const;

const searchResultSchema = z.object({
  total_count: z.number().int().nonnegative(),
  items: z.array(
    z.object({
      number: z.number().int().positive(),
      title: z.string(),
      html_url: z.string(),
      pull_request: z.object({ merged_at: z.string().nullable().optional() }).optional(),
    }),
  ),
});

/**
 * The read. Never returns a partial list: one item this build cannot read fails the whole read,
 * and the store fallback takes over (ADR-0062 amendment). Throws on a transport fault.
 */
async function readGithubMergedPullRequests(args: {
  userId: string;
  windowStart: Date;
  windowEnd: Date;
}): Promise<GithubMergedReadAttempt> {
  const connections = await listOwnedConnections(args.userId);

  // No issuer pin: the stored identity is GitHub's OAuth path, not the registry issuer.
  const connection = connections.find(
    (item) => builtInProviderForEndpoint(item.server.endpointUrl) === "github",
  );

  if (!connection || connection.status !== "ready") return { status: "no_connection" };

  const deadline = AbortSignal.timeout(GITHUB_MERGED_READ_TIMEOUT_MS);

  const prepared = await getMcpConnectionManager().prepareToolCall(connection.id, deadline);

  const readAt = deliveryInstantNow();

  const envelope = await prepared.call(
    {
      kind: "mcp",
      connectionId: connection.id,
      // The registry declares this name, so admission fails the catalog when it leaves it out.
      remoteName: "search_pull_requests" satisfies (typeof GITHUB_MCP_CODE_CALLED_TOOLS)[number],
      catalogRevision: prepared.catalog.revision,
    },
    {
      // GitHub documents the `+00:00` date-time form (ADR-0068), which `githubSearchDateTime` emits.
      query: `is:pr is:merged author:@me merged:${githubSearchDateTime(args.windowStart)}..${githubSearchDateTime(args.windowEnd)}`,
      perPage: SEARCH_PAGE_SIZE,
      sort: "updated",
      order: "desc",
      fields: SEARCH_FIELDS,
    },
    { result: "structured", signal: deadline },
  );

  if (envelope.outcome !== "completed") return { status: "truncated" };

  const parsed = parseMcpToolResult(envelope.result, searchResultSchema);

  if (!parsed) return { status: "bad_shape", detail: "schema mismatch" };

  const items: GithubMergedPullRequest[] = [];

  for (const item of parsed.items) {
    const mergedAtText = item.pull_request?.merged_at;
    const mergedAt = mergedAtText ? new Date(mergedAtText) : null;

    // The query filters the window too, so a drop here is provider drift or a shape this build
    // cannot read. One drop fails the whole read: the read never gives a partial list.
    if (
      !mergedAt ||
      Number.isNaN(mergedAt.getTime()) ||
      mergedAt < args.windowStart ||
      mergedAt > args.windowEnd
    ) {
      return { status: "bad_shape", detail: "unreadable or out-of-window merged_at" };
    }

    const url = canonicalizeGithubPullRequestUrl({ url: item.html_url });
    const parts = url ? parseGithubPullRequestUrl(url) : null;
    const title = item.title.trim().slice(0, DAY_SHAPE_TITLE_MAX);

    if (!url || !parts || parts.number !== item.number || !title) {
      return { status: "bad_shape", detail: "unreadable url, number, or title" };
    }

    items.push({ url, title, repoFullName: parts.repoFullName, number: parts.number, mergedAt });
  }

  return {
    status: "completed",
    read: { items, total: Math.max(parsed.total_count, items.length) },
    source: mcpServerSource({
      id: connection.serverId,
      endpointUrl: connection.server.endpointUrl,
    }),
    account: { kind: "mcp_connection", connectionId: connection.id },
    readAt,
  };
}

/**
 * Fold each read merge into the row that its URL key resolves. A merge with no row mints nothing.
 * A resolved row is skipped, and the store's guards decide the rest. Returns the fold count.
 */
async function foldGithubMergedPullRequests(args: {
  userId: string;
  source: SourceIdentity;
  account: SourceAccount;
  readAt: DeliveryInstant;
  items: readonly GithubMergedPullRequest[];
}): Promise<number> {
  const { userId, source, account, readAt, items } = args;

  const refs = await objectStateStore.resolveByKeys(
    userId,
    "github",
    "pull_request_url",
    items.map((item) => item.url),
  );

  const pullRefs = [...refs.values()].filter((ref) => ref.kind === "pull_request");
  const states = await objectStateStore.getStates(userId, pullRefs);
  let folded = 0;

  for (const item of items) {
    const ref = refs.get(item.url);
    const state = ref ? states.get(ref.objectId) : undefined;

    // A merged row is final. A re-fold would only move its `stateDeliveredAt` into a later window,
    // and the store fallback would then list it as shipped a second time.
    if (!ref || !state || state.stateCategory === "resolved") continue; // drift-ok: skips a no-op write, not a closure test

    const event: GithubMergedPullReadEvent = {
      provider: "github",
      eventType: GITHUB_MERGED_PULL_READ_EVENT_TYPE,
      payload: { externalId: ref.externalId, ...item },
    };

    await objectStateStore.applyEvent({
      userId,
      event,
      source,
      account,
      // The read goes around the broker, so it has no `mcp_invocation` row.
      evidence: null,
      deliveredAt: readAt,
    });
    folded += 1;
  }

  return folded;
}

/**
 * Read, then fold. Never throws: a failed fold keeps the read, and a failed read becomes
 * `failed`. Every fault is logged under the `err` key, so nothing is swallowed.
 */
export async function gatherGithubMergedPullRequests(args: {
  userId: string;
  windowStart: Date;
  windowEnd: Date;
}): Promise<GithubMergedReadOutcome> {
  let attempt: GithubMergedReadAttempt;

  try {
    attempt = await readGithubMergedPullRequests(args);
  } catch (err) {
    attempt = { status: "failed", err };
  }

  if (attempt.status === "failed") {
    logger.warn({ err: attempt.err }, "[github.merged] read failed");
  } else if (attempt.status === "truncated" || attempt.status === "bad_shape") {
    logger.warn(
      attempt.status === "bad_shape" ? { detail: attempt.detail } : {},
      "[github.merged] unreadable result; shipped falls back to the store",
    );
  }

  if (attempt.status !== "completed") return attempt;

  const outcome: GithubMergedReadOutcome = { status: "completed", read: attempt.read };

  if (attempt.read.items.length === 0) return outcome;

  // The read is still proof for `shipped`, but a fact with no source must not set a state.
  if (!attempt.source) {
    logger.warn("[github.merged] connection has no source; the fold is skipped");

    return outcome;
  }

  try {
    await foldGithubMergedPullRequests({
      userId: args.userId,
      source: attempt.source,
      account: attempt.account,
      readAt: attempt.readAt,
      items: attempt.read.items,
    });
  } catch (err) {
    // The read is still proof for `shipped`. The next gather retries the fold.
    logger.warn({ err }, "[github.merged] fold failed");
  }

  return outcome;
}

/** The read's merges in the `shipped` shape, newest by merge time first. */
export function shippedFromGithubRead(read: GithubMergedRead, limit: number): DayShape["shipped"] {
  return read.items
    .toSorted((a, b) => b.mergedAt.getTime() - a.mergedAt.getTime())
    .slice(0, limit)
    .map((item) => ({ title: item.title, url: item.url }));
}
