import {
  canonicalizeVercelTargetId,
  type DeploymentStatus,
  type FactHandler,
  getObjectDef,
  integrationEntry,
  parseGitBranchRef,
  vercelDeploymentOutcome,
  vocabularyHoldsDomain,
  vocabularyRows,
} from "@alfred/contracts";
import { declaredRegistrableDomain, type ThingKey, thingKey } from "@alfred/contracts/thing-key";
import type { GithubPayload } from "../ingress/receipt-schemas";
import type { VercelPullEvent } from "./events";
import { attemptCreatedAttribute } from "./fold-rules";
import type { ObjectStateDelta } from "./store";

/**
 * The handler version of each fact of this reducer (ADR-0141 decision 1). Increase the version when
 * the same input gives a different fact.
 */
export const VERCEL_STATE_REDUCER = {
  name: "vercel-object-state",
  version: 3,
} as const satisfies FactHandler;

/**
 * The domain of a Vercel key with no URL: the `domain` of the registry entry (ADR-0122 decision 3c,
 * amendment 2026-12-11).
 */
const VERCEL_DOMAIN = declaredRegistrableDomain(integrationEntry("vercel").domain);

/** The thing domains of the Vercel vocabulary: `vercel.com` and `vercel.app`. */
const VERCEL_ROWS = vocabularyRows(getObjectDef("vercel"));

/**
 * An attempt is keyed by its preview URL, which starts on `vercel.app`. A preview URL on another
 * domain (a "Preview Deployment Suffix" of a Pro team) does not name a Vercel thing, so the
 * deployment id and its project in the same receipt key it. With neither, it has no key.
 */
function deploymentAttemptThing(
  url: string | undefined | null,
  deploymentId: string,
  projectId: string | undefined,
): ThingKey | null {
  const byUrl = url ? thingKey({ url }) : null;

  if (byUrl && vocabularyHoldsDomain(VERCEL_ROWS, byUrl.domain)) return byUrl;

  return projectId
    ? thingKey({ domain: VERCEL_DOMAIN, scope: { project: projectId }, id: [deploymentId] })
    : null;
}

/**
 * A target is a branch and an environment of one project, and its key does not change when a later
 * attempt changes the target's URL. Its scope is the project in the same receipt (ADR-0122
 * decision 3c, amendment 2026-12-11): the project that a pull read the deployment from, or
 * `client_payload.project.id` of a relayed pointer. Thus two projects of one repo are two targets.
 * With no project, the target has no key.
 */
export function vercelTargetThing(
  projectId: string | null | undefined,
  branch: string,
  environment: string,
): ThingKey | null {
  return projectId
    ? thingKey({
        domain: VERCEL_DOMAIN,
        scope: { project: projectId },
        id: [parseGitBranchRef(branch) ?? branch, environment],
      })
    : null;
}

/** What a relayed deployment event says: which target to check, and what the relay claims. */
export interface VercelPointer {
  target: { repoFullName: string; branch: string; environment: string; projectId: string };
  /** Orders the checks. It is never a state (ADR-0141 decision 9). */
  claimed: DeploymentStatus;
}

/**
 * Read the pointer of a GitHub `repository_dispatch` (#1167). Vercel writes `client_payload`, but any
 * token that can write to the repository can send one, so it proves no state. `null` for a deletion,
 * an unknown action, and a body that names no target.
 */
export function vercelPointerOf(
  payload: GithubPayload<"repository_dispatch">,
): VercelPointer | null {
  const deployment = payload.client_payload;
  const claimed = vercelDeploymentOutcome(payload.action, deployment?.state?.detail);
  const repoFullName = payload.repository?.full_name;
  const environment = deployment?.environment;
  const projectId = deployment?.project?.id;
  // The deployment's branch, not top-level `branch`: `repository_dispatch` always reports the
  // default branch. It arrives as `main`, `refs/heads/main`, or a tag or pull ref, and a ref that is
  // not a branch names no target.
  const branch = deployment?.git?.ref ? parseGitBranchRef(deployment.git.ref) : null;

  if (!claimed || !repoFullName || !environment || !projectId || !branch) return null;

  return { target: { repoFullName, branch, environment, projectId }, claimed };
}

/**
 * Vercel reducer (#1193). Pure. Folds a verified pull into an attempt delta plus a target delta
 * (`owner/repo#branch#environment`, keyed by its project), which closes by succession. The reading
 * names the project that holds the deployment. Re-derives the target id: the canonical form is a
 * runtime fact, not a type.
 */
export function reduceVercelEvent({
  payload: { target, reading },
}: VercelPullEvent): ObjectStateDelta[] {
  const token = reading.status;
  const deploymentId = reading.attemptId;

  if (!deploymentId) return [];

  const { repoFullName, branch, environment } = target;
  const { url, attemptCreatedAt, projectId } = reading;
  const attemptThing = deploymentAttemptThing(url, deploymentId, projectId);
  const deltas: ObjectStateDelta[] = [];

  // No key drops this delta only (ADR-0122 decision 3c). The target has its own key.
  if (attemptThing) {
    deltas.push({
      thing: attemptThing,
      kind: "deployment_attempt",
      externalId: `deployment:${deploymentId}`,
      nativeState: token,
      closureSource: "verified_pull",
      // No `providerEventTime`: Vercel gives the creation time of the deployment, not the time of
      // this status. The target keeps it as `attempt_created`, to order its attempts.
      ...(url ? { url } : {}),
      ...(repoFullName ? { repo: repoFullName } : {}),
      attributes: {
        deployment_id: deploymentId,
        status: token,
        ...(environment ? { environment } : {}),
      },
      keys: [{ keyKind: "deployment_id", keyValue: deploymentId }],
    });
  }

  if (!repoFullName || !branch || !environment) return deltas;

  const targetId = canonicalizeVercelTargetId({ repoFullName, branch, environment });
  const targetThing = vercelTargetThing(projectId, branch, environment);

  if (!targetId || !targetThing) return deltas;

  deltas.push({
    thing: targetThing,
    kind: "deployment_target",
    // Only the target has the name. An attempt is history, so the name does not find it.
    title: reading.targetName,
    externalId: targetId,
    nativeState: token,
    closureSource: "verified_pull",
    ...(url ? { url } : {}),
    repo: repoFullName,
    attributes: {
      deployment_id: deploymentId,
      status: token,
      provider_status: reading.providerStatus,
      branch,
      environment,
      ...attemptCreatedAttribute(deploymentId, attemptCreatedAt),
    },
    keys: [{ keyKind: "deployment_target", keyValue: targetId }],
  });

  return deltas;
}
