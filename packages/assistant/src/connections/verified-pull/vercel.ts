import {
  canonicalizeVercelTargetId,
  type DeploymentStatus,
  eventTypeName,
  type InboundEventSource,
  INTEGRATION_ACTIVITY_TITLE_MAX,
  parseGitBranchRef,
} from "@alfred/contracts";
import { parseScopedThingKey, type ThingKey } from "@alfred/contracts/thing-key";
import { db } from "@alfred/db";
import { documents, typedEventReceipts } from "@alfred/db/schemas";
import { activeBearerAccountId } from "@alfred/integrations/shared";
import {
  vercelClientForUser,
  type VercelClient,
  type VercelProject,
} from "@alfred/integrations/vercel";
import { logger } from "@alfred/logging";
import { and, desc, eq, gte } from "drizzle-orm";
import { z } from "zod";
import { parseGithubEvent } from "../ingress/receipt-schemas";
import { receiptDocumentJoin } from "../ingestion/receipt-document";
import {
  vercelPointerOf,
  vercelTargetThing,
  VERIFIED_PULL_EVENT_TYPE,
  type DeliveryInstant,
  deliveryInstantNow,
  type VercelPullEvent,
  type VercelPullReading,
} from "../object-state";
import {
  MAX_VERIFIED_PULL_TARGETS,
  provesState,
  type VerifiedPullPointer,
  type VerifiedPullProvider,
  type VerifiedPullRead,
  verifiedPullVerdict,
} from "./driver";

/**
 * Vercel's half of the verified pull (#1193). It is the only writer of Vercel state. The GitHub
 * `repository_dispatch` relay only points at a target to read (ADR-0141 decision 9). A target row is
 * keyed by the project, the branch, and the environment.
 *
 * Reads go over the curated Vercel grant, not Vercel MCP: its auth server accepts
 * only loopback redirects (`docs/plans/archive/vercel-mcp-retirement.md`). The client reads
 * `/v10/projects` and `/v7/deployments` with the install's `team_id` as `?teamId=`.
 * Both shapes were measured from the production container on 2026-10-17 and matched (#1193).
 * A body the client's schema refuses still throws, and the throw reads as unverified here.
 * A deployment counts only if it names its own repo, branch, and environment.
 */

/** The identity the relayed pointer and the pull share. The fold input owns the shape. */
type VercelTargetIdentity = VercelPullEvent["payload"]["target"];

/**
 * A target to read. `projectId` is the project of the row's key, so the read reads that project
 * only. `null`: the key names no project, so the read finds the projects through the repo.
 */
export type VercelPullTarget = VercelTargetIdentity & { projectId: string | null };

interface VercelProjectRef {
  projectId: string;
  name: string;
  linkedRepo: string | null;
}

/** Targets of one project share one list request, so each reading keeps the start of that request. */
interface VercelTimedReading extends VercelPullReading {
  requestedAt: DeliveryInstant;
}

interface VercelDeploymentReading {
  targetId: string;
  target: VercelTargetIdentity;
  reading: VercelTimedReading;
}

/** One project's deployment list. */
interface VercelProjectDeployments {
  /** Readable deployments, newest first. */
  readings: VercelDeploymentReading[];
  /**
   * Targets with a deployment in a state outside `VERCEL_DEPLOYMENT_STATES`, and the creation time
   * of the newest one in ms. `Infinity` when it gives none, because it can then be the newest.
   */
  unknownStateTargets: ReadonlyMap<string, number>;
}

interface VercelReadSession {
  /** The credential's account. The client is pinned to it, so each read names it. */
  accountId: string;
  client: VercelClient;
  /** The caller's abort for every call of the session. */
  signal: AbortSignal | undefined;
  projects: readonly VercelProjectRef[];
  /**
   * Projects of a repo the scan missed, by lowercased `owner/repo`, or `null` after a fault. One
   * lookup per repo per gather.
   */
  repoProjects: Map<string, Promise<VercelProjectRef[] | null>>;
  /** One read per project per gather, shared by every target. */
  deployments: Map<string, Promise<VercelProjectDeployments | null>>;
}

/** Sent as the list limit of the scan and of each repo lookup, so it also caps the deployments calls. */
const VERCEL_PROJECT_SCAN_LIMIT = 10;

/** Safe only because `/v7/deployments` is newest first: the cap drops the oldest. */
const VERCEL_DEPLOYMENT_READ_LIMIT = 100;

function toProjectRef(project: VercelProject): VercelProjectRef {
  return { projectId: project.id, name: project.name, linkedRepo: project.linkedRepo };
}

/** `repo` is a lowercased `owner/repo`. */
function linksRepo(project: VercelProjectRef, repo: string): boolean {
  return project.linkedRepo?.toLowerCase() === repo;
}

/** `null` for no grant or a refused grant; the driver treats both the same. */
async function openVercelRead(
  userId: string,
  signal: AbortSignal | undefined,
): Promise<VercelReadSession | null> {
  try {
    const accountId = await activeBearerAccountId(userId, "vercel");

    if (accountId === null) return null;

    // No retry: a gather waits on this, and the next gather tries again (as ADR-0104).
    const client = vercelClientForUser({ userId, retry: "none", accountRef: accountId });
    const listed = await client.projects({ limit: VERCEL_PROJECT_SCAN_LIMIT, signal });

    return {
      accountId,
      client,
      signal,
      projects: listed.map(toProjectRef),
      repoProjects: new Map(),
      deployments: new Map(),
    };
  } catch {
    return null;
  }
}

/** Vercel's documented deployment states. The client keeps the wire value a `string`. */
const VERCEL_DEPLOYMENT_STATES = [
  "READY",
  "ERROR",
  "BUILDING",
  "INITIALIZING",
  "QUEUED",
  "CANCELED",
  "DELETED",
] as const;

const vercelDeploymentStateSchema = z.enum(VERCEL_DEPLOYMENT_STATES);

/**
 * `satisfies` forces a verdict for every documented state. `null`: the deployment proves no health,
 * so it is skipped, and a target with only such deployments can read as `absent`.
 */
const VERDICT_BY_VERCEL_STATE = {
  READY: "success",
  ERROR: "failure",
  BUILDING: "pending",
  INITIALIZING: "pending",
  QUEUED: "pending",
  CANCELED: null,
  DELETED: null,
} satisfies Record<(typeof VERCEL_DEPLOYMENT_STATES)[number], DeploymentStatus | null>;

/** `"unknown"` for a missing state or one this build does not know, for example `BLOCKED`. */
function collapseVercelState(
  state: string | null | undefined,
): DeploymentStatus | null | "unknown" {
  const known = vercelDeploymentStateSchema.safeParse(state);

  return known.success ? VERDICT_BY_VERCEL_STATE[known.data] : "unknown";
}

function parseProviderInstant(value: number | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;

  const time = new Date(value);

  return Number.isNaN(time.getTime()) ? null : time;
}

/** Deployments of one project, cached per gather. `null` proves nothing. */
function readProjectDeployments(
  session: VercelReadSession,
  projectId: string,
): Promise<VercelProjectDeployments | null> {
  const cached = session.deployments.get(projectId);

  if (cached) return cached;

  const requestedAt = deliveryInstantNow();

  const pending = session.client
    .deployments({
      projectId,
      limit: VERCEL_DEPLOYMENT_READ_LIMIT,
      signal: session.signal,
    })
    .then((deployments) => {
      const readings: VercelDeploymentReading[] = [];
      const unknownStateTargets = new Map<string, number>();

      for (const deployment of deployments) {
        const status = collapseVercelState(deployment.state);
        const branch = deployment.git?.ref ? parseGitBranchRef(deployment.git.ref) : null;

        // Only the deployment's own claim names a target; never infer it from the project.
        if (status === null || !branch || !deployment.git || !deployment.environment) continue;

        const target: VercelTargetIdentity = {
          repoFullName: `${deployment.git.org}/${deployment.git.repo}`,
          branch,
          environment: deployment.environment,
        };

        const targetId = canonicalizeVercelTargetId(target);

        if (!targetId) continue;

        if (status === "unknown") {
          const createdAt =
            parseProviderInstant(deployment.createdAt)?.getTime() ?? Number.POSITIVE_INFINITY;

          unknownStateTargets.set(
            targetId,
            Math.max(createdAt, unknownStateTargets.get(targetId) ?? Number.NEGATIVE_INFINITY),
          );
          continue;
        }

        const url = deployment.url ?? null;

        readings.push({
          targetId,
          target,
          reading: {
            projectId,
            status,
            // A state that gives a verdict is in the schema, so it is present.
            providerStatus: deployment.state ?? status,
            targetName: deployment.name,
            attemptId: deployment.uid,
            attemptCreatedAt: parseProviderInstant(deployment.createdAt),
            url: url && !url.includes("://") ? `https://${url}` : url,
            requestedAt,
          },
        });
      }

      // Do not trust server order. No instant sorts last; ties keep server order.
      readings.sort(
        (a, b) =>
          (b.reading.attemptCreatedAt?.getTime() ?? Number.NEGATIVE_INFINITY) -
          (a.reading.attemptCreatedAt?.getTime() ?? Number.NEGATIVE_INFINITY),
      );

      return { readings, unknownStateTargets };
    })
    // An error proves nothing, so return `null`, never a partial reading.
    .catch((err: unknown) => {
      logger.warn({ err, projectId }, "[vercel.verify] deployment list failed");

      return null;
    });

  session.deployments.set(projectId, pending);

  return pending;
}

/**
 * Projects linked to the repo, by Vercel's `repoUrl` filter (#1351). Measured 2026-10-17: the
 * filter matches the owner case-sensitively, so send the display case, not the lowercased id. Only
 * an exact link counts. A fault returns `null`, so it is not taken for a repo with no project.
 */
function lookupRepoProjects(
  session: VercelReadSession,
  repoFullName: string,
): Promise<VercelProjectRef[] | null> {
  const repo = repoFullName.toLowerCase();
  const cached = session.repoProjects.get(repo);

  if (cached) return cached;

  const pending = session.client
    .projects({
      limit: VERCEL_PROJECT_SCAN_LIMIT,
      repoUrl: `https://github.com/${repoFullName}`,
      signal: session.signal,
    })
    .then((listed) => listed.map(toProjectRef).filter((project) => linksRepo(project, repo)))
    .catch((err: unknown) => {
      logger.warn({ err }, "[vercel.verify] repo project lookup failed");

      return null;
    });

  session.repoProjects.set(repo, pending);

  return pending;
}

/**
 * The newest reading across the projects that names the target. The reading names its project.
 * `unreadable`: a deployment in an unknown state is newer, so the older one is not the current
 * state. `faulted`: a list faulted, so a miss proves nothing.
 */
async function newestTargetReading(
  session: VercelReadSession,
  projectIds: readonly string[],
  targetId: string,
): Promise<{ latest: VercelTimedReading | "unreadable" | null; faulted: boolean }> {
  let latest: VercelTimedReading | null = null;
  let unknownAt = Number.NEGATIVE_INFINITY;
  let faulted = false;

  for (const projectId of projectIds) {
    const listed = await readProjectDeployments(session, projectId);

    if (!listed) faulted = true;

    unknownAt = Math.max(
      unknownAt,
      listed?.unknownStateTargets.get(targetId) ?? Number.NEGATIVE_INFINITY,
    );

    const match = listed?.readings.find((item) => item.targetId === targetId);

    if (!match) continue;

    const matchTime = match.reading.attemptCreatedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
    const latestTime = latest?.attemptCreatedAt?.getTime() ?? Number.NEGATIVE_INFINITY;

    if (!latest || matchTime > latestTime) latest = match.reading;
  }

  const latestTime = latest?.attemptCreatedAt?.getTime() ?? Number.NEGATIVE_INFINITY;

  if (unknownAt > latestTime) return { latest: "unreadable", faulted };

  return { latest, faulted };
}

/** The ids of the projects, in order. */
function projectIdsOf(projects: readonly VercelProjectRef[]): string[] {
  return projects.map((project) => project.projectId);
}

/**
 * The newest deployment that names this target. A target whose key names a project reads that
 * project only: several projects of one repo are several targets. Any other target reads the
 * scanned projects linked to its repo or with an unknown link. The scan holds only the most recent
 * projects, so the repo is also looked up when the scan links no project to it, and before a miss
 * counts as `absent`. A fault that could hide a match returns `null`.
 */
async function readVercelDeploymentStatusFromSession(
  session: VercelReadSession,
  target: VercelPullTarget,
): Promise<VerifiedPullRead<VercelTimedReading>> {
  const targetId = canonicalizeVercelTargetId(target);

  if (!targetId) return null;

  if (target.projectId !== null) {
    const own = await newestTargetReading(session, [target.projectId], targetId);

    if (own.latest) return own.latest;

    return own.faulted ? null : "absent";
  }

  const repo = target.repoFullName.toLowerCase();

  const scanned = session.projects.filter(
    (project) => project.linkedRepo === null || linksRepo(project, repo),
  );

  const fromScan = await newestTargetReading(session, projectIdsOf(scanned), targetId);

  if (fromScan.latest && scanned.some((project) => project.linkedRepo !== null)) {
    return fromScan.latest;
  }

  const repoProjects = await lookupRepoProjects(session, target.repoFullName);

  // Cached per gather, so the scanned projects are not read again.
  const all = await newestTargetReading(
    session,
    projectIdsOf([...scanned, ...(repoProjects ?? [])]),
    targetId,
  );

  if (all.latest) return all.latest;

  return repoProjects === null || all.faulted ? null : "absent";
}

/** Any failure, and a read that proves no state, returns `null`, never a guessed state. */
export async function readVercelDeploymentStatus(
  userId: string,
  target: VercelPullTarget,
): Promise<VercelPullReading | null> {
  try {
    const session = await openVercelRead(userId, undefined);
    const reading = session ? await readVercelDeploymentStatusFromSession(session, target) : null;

    return provesState(reading) ? reading : null;
  } catch {
    return null;
  }
}

/**
 * Bootstrap targets before any row exists: the first `limit` distinct ones. Each target names the
 * project that holds it, so two projects of one repo give two targets. A fault finds none.
 */
export async function discoverVercelTargets(
  userId: string,
  limit: number = MAX_VERIFIED_PULL_TARGETS,
): Promise<VercelPullTarget[]> {
  try {
    const session = await openVercelRead(userId, undefined);

    if (!session) return [];

    const targets = new Map<string, VercelPullTarget>();

    for (const { projectId } of session.projects) {
      for (const item of (await readProjectDeployments(session, projectId))?.readings ?? []) {
        if (targets.size >= limit) return [...targets.values()];

        const seen = JSON.stringify([projectId, item.targetId]);

        if (!targets.has(seen)) targets.set(seen, { ...item.target, projectId });
      }
    }

    return [...targets.values()];
  } catch {
    return [];
  }
}

/** A target with no event for this long is not checked for an older one. */
const VERCEL_POINTER_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

const VERCEL_POINTER_RECEIPT_LIMIT = 500;

/**
 * The targets that recent `repository_dispatch` receipts name, from the newest receipt of each: a
 * claimed failure first, then the newest. The stored receipt is the pointer, so a check that fails
 * loses nothing.
 */
async function readVercelPointers(
  userId: string,
): Promise<VerifiedPullPointer<VercelPullTarget>[]> {
  const receipts = await db()
    .select({ deliveredAt: typedEventReceipts.deliveredAt, body: documents.raw })
    .from(typedEventReceipts)
    .innerJoin(documents, receiptDocumentJoin(typedEventReceipts))
    .where(
      and(
        eq(typedEventReceipts.userId, userId),
        eq(typedEventReceipts.provider, "github" satisfies InboundEventSource),
        eq(typedEventReceipts.eventType, eventTypeName("github", "repository_dispatch")),
        gte(typedEventReceipts.deliveredAt, new Date(Date.now() - VERCEL_POINTER_LOOKBACK_MS)),
      ),
    )
    .orderBy(desc(typedEventReceipts.deliveredAt))
    .limit(VERCEL_POINTER_RECEIPT_LIMIT);

  const newest = new Map<string, VerifiedPullPointer<VercelPullTarget> & { failed: boolean }>();

  for (const { deliveredAt, body } of receipts) {
    const event = parseGithubEvent("repository_dispatch", body);

    const pointer =
      event?.eventType === "repository_dispatch" ? vercelPointerOf(event.payload) : null;

    if (!pointer) continue;

    const { target, claimed } = pointer;
    const key = vercelTargetThing(target.projectId, target.branch, target.environment)?.key;

    if (key && !newest.has(key)) {
      newest.set(key, { target, deliveredAt, failed: claimed === "failure" });
    }
  }

  // The sort is stable, so each part stays newest first.
  return [...newest.values()].toSorted((a, b) => Number(b.failed) - Number(a.failed));
}

/**
 * The only minter of the pull event `reduceVercelEvent` folds. Takes a parsed reading, never text.
 * The project of the event is the project of the reading, which holds the deployment.
 */
function mintVercelPullReceipt(
  { repoFullName, branch, environment }: VercelPullTarget,
  reading: VercelPullReading,
): VercelPullEvent {
  return {
    provider: "vercel",
    eventType: VERIFIED_PULL_EVENT_TYPE,
    payload: { target: { repoFullName, branch, environment }, reading },
  };
}

/**
 * The project of a stored target key `project#branch#environment`, when the key names this branch
 * and environment. `null` for a key with another scope, such as a repository.
 */
function projectOfTargetKey(
  thing: ThingKey | null,
  branch: string,
  environment: string,
): string | null {
  const parsed = thing ? parseScopedThingKey(thing, 2) : null;

  if (!parsed || !("project" in parsed.scope)) return null;

  const [keyBranch, keyEnvironment] = parsed.id;

  return keyBranch === branch && keyEnvironment === environment ? parsed.scope.project : null;
}

export const vercelVerifiedPullProvider: VerifiedPullProvider<
  VercelPullEvent,
  VercelPullTarget,
  VercelReadSession,
  never
> = {
  vocabulary: "vercel",
  // The session reads through the Vercel credential (#1193), not the GitHub relay of the push.
  source: { kind: "integration", slug: "vercel" },
  targetKind: "deployment_target",
  attemptKeyKind: "deployment_id",

  /** The relayed `repository_dispatch` points at every failure, so a mail adds nothing (#1357). */
  digestSignalsFailure: null,
  readPointers: readVercelPointers,

  /**
   * Segments cannot hold `#`, so a three-part split is exact. The id is lowercased,
   * so `row.repo` gives the display case when it agrees. The project comes from the row's key.
   */
  targetFromRow(row) {
    const [repoFullName, branch, environment, ...rest] = row.externalId.split("#");

    if (!repoFullName || !branch || !environment || rest.length > 0) return null;

    const projectId = projectOfTargetKey(row.thing, branch, environment);

    if (!projectId) return null;

    // The project can move repositories while the stored reference keeps its first spelling.
    const repo = row.repo ?? repoFullName;

    return {
      repoFullName: repo,
      branch,
      environment,
      projectId,
    };
  },

  canonicalTargetId: canonicalizeVercelTargetId,
  targetThing: ({ projectId, branch, environment }) =>
    vercelTargetThing(projectId, branch, environment),
  discoverTargets: discoverVercelTargets,
  openSession: openVercelRead,
  accountOf: (session) => ({ kind: "credential", accountId: session.accountId }),
  // The target already carries every name the verdict line needs.
  resolveNames: async () => new Map<string, never>(),
  readStatus: readVercelDeploymentStatusFromSession,
  mintReceipt: mintVercelPullReceipt,

  labelOf: ({ projectId, repoFullName, branch, environment }) => ({
    name: `${repoFullName} ${branch} · ${projectId ?? "unknown project"}`,
    environment,
  }),

  toActivityItem(result) {
    const project = result.target.projectId ?? "unknown project";
    const where = `${project} · ${result.target.repoFullName} ${result.target.branch} (${result.target.environment})`;

    const { word, ...verdict } = verifiedPullVerdict(result);

    return {
      id: `vercel-pull:${project}:${result.targetId || "unknown"}:${result.attemptId ?? "unverified"}`,
      provider: "vercel",
      source: "direct_api",
      activityCategory: "deploy",
      providerKind: "vercel.deployment_status",
      title: `Vercel deployment ${word}: ${where}`.slice(0, INTEGRATION_ACTIVITY_TITLE_MAX),
      ...verdict,
    };
  },
};
