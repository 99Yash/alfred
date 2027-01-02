import type {
  DeploymentStatus,
  EventTypeForSource,
  InboundEventSource,
  McpHealthObjectTitle,
  McpHealthObjectUrl,
  StateCategory,
} from "@alfred/contracts";
import { type GithubPayload, parseGithubEvent } from "../ingress/receipt-schemas";

/**
 * The fold input (ADR-0062): one member per (provider, event type), each with a typed payload. A
 * stored receipt enters through {@link parseReceiptEvent}. A verified pull and an MCP health read
 * build their member in process.
 */

/** Synthetic verified-pull type for both Railway (#1094) and Vercel (#1193). */
export const VERIFIED_PULL_EVENT_TYPE = "deployment_status";

/**
 * Synthetic GitHub read (ADR-0062 amendment 2026-10-27): a merge that a live search proved. It
 * carries the external id of a row that a webhook minted, so the read never mints a row.
 */
export const GITHUB_MERGED_PULL_READ_EVENT_TYPE = "merged_pull_read";

/**
 * Synthetic GitHub read (ADR-0120 decision 5): the state of one pull request, from the REST read of
 * `verifyLoops`. It carries the full identity, so it can mint the row when no webhook did (case 3).
 */
export const GITHUB_PULL_REQUEST_READ_EVENT_TYPE = "pull_request_read";

/** The one synthetic event an owner-reviewed MCP health pull may fold. */
export const MCP_APPROVED_HEALTH_EVENT_TYPE = "mcp.approved_health";

const MAX_CONNECTION_ID_LENGTH = 128;

const MAX_LOOP_KEY_LENGTH = 512;

declare const approvedMcpHealthExternalIdBrand: unique symbol;

/** `connectionId|loopKey`. Branded, so an MCP event can only carry an id this file checked. */
export type ApprovedMcpHealthExternalId = string & {
  readonly [approvedMcpHealthExternalIdBrand]: true;
};

/**
 * Namespace a loop key by its connection, so two services that both return `ENG-123` stay separate.
 */
export function approvedMcpHealthExternalId(input: {
  connectionId: string;
  loopKey: string;
}): ApprovedMcpHealthExternalId | null {
  if (
    input.connectionId.length === 0 ||
    input.connectionId.length > MAX_CONNECTION_ID_LENGTH ||
    input.loopKey.length === 0 ||
    input.loopKey.length > MAX_LOOP_KEY_LENGTH ||
    input.connectionId.includes("|") ||
    input.loopKey.includes("|")
  ) {
    return null;
  }

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the brand's mint, after the length and separator checks
  return `${input.connectionId}|${input.loopKey}` as ApprovedMcpHealthExternalId;
}

/**
 * The connection of an id that {@link approvedMcpHealthExternalId} minted. `null` for a string of
 * another shape, for example a stored row from an older format.
 */
export function approvedMcpHealthConnectionId(externalId: string): string | null {
  const [connectionId, loopKey, ...rest] = externalId.split("|");

  return connectionId && loopKey && rest.length === 0 ? connectionId : null;
}

/** What one read proved. A `null` read mints nothing and never closes a loop (ADR-0048-D). */
export interface VerifiedPullReading {
  status: DeploymentStatus;
  /** The status in the word of the provider, for example `CRASHED`. `status` drops this detail. */
  providerStatus: string;
  /** What the provider calls the target. It is for display and for the name lookup, never identity. */
  targetName?: string | undefined;
  /** The dedup key, such as a deployment id. */
  attemptId: string;
  /** Orders one attempt against another. It does not date `status` (ADR-0141 decision 8). */
  attemptCreatedAt: Date | null;
  url: string | null;
}

/**
 * A Vercel read names the project that holds the deployment. The project is the scope of the
 * target key (ADR-0122 decision 3c, amendment 2026-12-11), as `client_payload.project.id` is for
 * the dispatch.
 */
export interface VercelPullReading extends VerifiedPullReading {
  projectId: string;
}

export type ObjectStateEvent =
  | { provider: "github"; eventType: "pull_request"; payload: GithubPayload<"pull_request"> }
  | { provider: "github"; eventType: "check_suite"; payload: GithubPayload<"check_suite"> }
  | {
      provider: "github";
      eventType: typeof GITHUB_MERGED_PULL_READ_EVENT_TYPE;
      payload: {
        /** The existing row's external id, found through its `pull_request_url` key. */
        externalId: string;
        mergedAt: Date;
        title: string;
        /** Canonical, as `canonicalizeGithubPullRequestUrl` gives it. */
        url: string;
        repoFullName: string;
        number: number;
      };
    }
  | {
      provider: "github";
      eventType: typeof GITHUB_PULL_REQUEST_READ_EVENT_TYPE;
      payload: {
        /** GitHub's numeric id, the external id of the row. */
        githubId: number;
        nativeState: "open" | "closed" | "merged";
        /** The merge or close time. `null` for an open pull request. */
        providerEventTime: Date | null;
        title: string;
        /** Canonical, as `canonicalizeGithubPullRequestUrl` gives it. */
        url: string;
        repoFullName: string;
        number: number;
      };
    }
  | {
      provider: "vercel";
      eventType: typeof VERIFIED_PULL_EVENT_TYPE;
      payload: {
        target: { repoFullName: string; branch: string; environment: string };
        reading: VercelPullReading;
      };
    }
  | {
      provider: "railway";
      eventType: typeof VERIFIED_PULL_EVENT_TYPE;
      payload: {
        target: { projectId: string; serviceId: string; environmentId: string };
        reading: VerifiedPullReading;
      };
    }
  | {
      provider: "mcp";
      eventType: typeof MCP_APPROVED_HEALTH_EVENT_TYPE;
      payload: {
        externalId: ApprovedMcpHealthExternalId;
        state: StateCategory;
        title: McpHealthObjectTitle | null;
        url: McpHealthObjectUrl | null;
      };
    };

export type VerifiedPullEvent = Extract<
  ObjectStateEvent,
  { eventType: typeof VERIFIED_PULL_EVENT_TYPE }
>;

/** The Railway member of the pull union. The Railway provider is generic over this, never the union. */
export type RailwayPullEvent = Extract<VerifiedPullEvent, { provider: "railway" }>;

/** The Vercel member of the pull union. The Vercel provider is generic over this, never the union. */
export type VercelPullEvent = Extract<VerifiedPullEvent, { provider: "vercel" }>;

/** The GitHub read member. The GitHub pull builds this, never the union. */
export type GithubMergedPullReadEvent = Extract<
  ObjectStateEvent,
  { eventType: typeof GITHUB_MERGED_PULL_READ_EVENT_TYPE }
>;

/** The pull request read member. The loop verifier builds this, never the union. */
export type GithubPullRequestReadEvent = Extract<
  ObjectStateEvent,
  { eventType: typeof GITHUB_PULL_REQUEST_READ_EVENT_TYPE }
>;

/** The MCP health member. The health producer and the reducer take this, never the union. */
export type ApprovedMcpHealthEvent = Extract<ObjectStateEvent, { provider: "mcp" }>;

/**
 * The one door from a stored receipt body to the fold. For one literal `source`, `eventType` is a
 * bare type of that source, so a stored `<source>.<type>` name does not compile; a caller that
 * holds a stored name narrows it first with `parseEventTypeName`, and a caller that holds a bare
 * `string` narrows it first with `isEventTypeForSource`. `null`: the type folds nothing, or the
 * body is not an object. A generic `S` is tier 5: it compiles with any inbound type and folds
 * nothing at runtime, returning `null`. The switch in each source parser names every declared
 * type, so a new type does not compile until that parser classifies it.
 */
export function parseReceiptEvent<S extends InboundEventSource>(
  source: S,
  eventType: EventTypeForSource<S>,
  raw: unknown,
): ObjectStateEvent | null {
  return receiptParser(source)(eventType, raw);
}

type ReceiptParsers = {
  [S in InboundEventSource]: (
    eventType: EventTypeForSource<S>,
    raw: unknown,
  ) => ObjectStateEvent | null;
};

// A new inbound source fails this `satisfies` until it has a parser.
const RECEIPT_PARSERS = {
  github: githubReceiptEvent,
} satisfies ReceiptParsers;

// The indexed return type keeps `source` and `eventType` correlated; a `switch` narrows only `source`.
function receiptParser<S extends InboundEventSource>(source: S): ReceiptParsers[S] {
  return RECEIPT_PARSERS[source];
}

function githubReceiptEvent(
  eventType: EventTypeForSource<"github">,
  raw: unknown,
): ObjectStateEvent | null {
  const event = parseGithubEvent(eventType, raw);

  if (!event) return null;

  switch (event.eventType) {
    case "pull_request":
    case "check_suite":
      return { provider: "github", ...event };
    // A relayed event is a pointer, so it sets no state (ADR-0141 decision 9). The verified pull
    // reads the pointer from the stored receipt (`readVercelPointers`).
    case "repository_dispatch":
    case "push":
    case "issues":
    case "pull_request_review":
      return null;
    default:
      // `parseGithubEvent` returns `null` first for an undeclared type, so no path gets here.
      return null;
  }
}
