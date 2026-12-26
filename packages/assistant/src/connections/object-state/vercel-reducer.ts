import {
  assertNever,
  canonicalizeVercelTargetId,
  type FactHandler,
  getObjectDef,
  integrationEntry,
  parseGitBranchRef,
  vercelDeploymentOutcome,
  vocabularyHoldsDomain,
  vocabularyRows,
} from "@alfred/contracts";
import { declaredRegistrableDomain, type ThingKey, thingKey } from "@alfred/contracts/thing-key";
import type { ObjectStateEvent } from "./events";
import { attemptCreatedAttribute } from "./fold-rules";
import type { ObjectStateDelta } from "./store";

/**
 * The handler version of each fact of this reducer (ADR-0141 decision 1). Increase the version when
 * the same input gives a different fact.
 */
export const VERCEL_STATE_REDUCER = {
  name: "vercel-object-state",
  version: 2,
} as const satisfies FactHandler;

type VercelFoldEvent = Extract<ObjectStateEvent, { provider: "vercel" }>;

type DispatchPayload = Extract<VercelFoldEvent, { eventType: "repository_dispatch" }>["payload"];

type PullPayload = Extract<VercelFoldEvent, { eventType: "deployment_status" }>["payload"];

/**
 * The domain of a Vercel key with no URL: the `domain` of the registry entry (ADR-0122 decision 3c,
 * amendment 2026-12-11). The domain does not depend on the relay: a GitHub `repository_dispatch`
 * carries Vercel's ids, so its keys are the keys of the Vercel read.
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
 * decision 3c, amendment 2026-12-11): `client_payload.project.id` of a dispatch, or the project
 * that a pull read the deployment from. Thus two projects of one repo are two targets. With no
 * project, the target has no key.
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

/**
 * Vercel reducer (#1167). Pure. Folds a verified push, or a verified pull (#1193), into an attempt
 * delta plus a target delta (`owner/repo#branch#environment`, keyed by its project), which closes
 * by succession. The push is a GitHub `repository_dispatch`: Vercel writes `client_payload`, and
 * only `repository.full_name` comes from GitHub's envelope. Action and detail meaning live in
 * `vercelDeploymentOutcome`, shared with the briefing line. Unproven input folds nothing
 * (ADR-0048-D).
 */
export function reduceVercelEvent(event: VercelFoldEvent): ObjectStateDelta[] {
  switch (event.eventType) {
    case "repository_dispatch":
      return reduceVercelDispatch(event.payload);
    case "deployment_status":
      return reduceVercelPull(event.payload);
    default:
      return assertNever(event, "Vercel event type");
  }
}

function reduceVercelDispatch(payload: DispatchPayload): ObjectStateDelta[] {
  const clientPayload = payload.client_payload;
  // A deletion folds nothing.
  const token = vercelDeploymentOutcome(payload.action, clientPayload?.state?.detail);

  if (!token) return [];

  const deploymentId = clientPayload?.id;

  if (!deploymentId) return [];

  const repoFullName = payload.repository?.full_name;
  // The deployment's branch, not top-level `branch`: `repository_dispatch` always reports the
  // default branch, so every preview would fold into one target.
  const gitRef = clientPayload.git?.ref;
  // Arrives as `main`, `refs/heads/main`, or a tag or pull ref. A non-branch ref names no target.
  const branch = gitRef ? parseGitBranchRef(gitRef) : null;
  const environment = clientPayload.environment;
  const url = clientPayload.url;
  const projectName = clientPayload.project?.name;
  const projectId = clientPayload.project?.id;
  const attemptThing = deploymentAttemptThing(url, deploymentId, projectId);
  const deltas: ObjectStateDelta[] = [];

  // No key drops this delta only (ADR-0122 decision 3c). The target has its own key.
  if (attemptThing) {
    deltas.push({
      thing: attemptThing,
      kind: "deployment_attempt",
      externalId: `deployment:${deploymentId}`,
      nativeState: token,
      closureSource: "verified_push",
      ...(url ? { url } : {}),
      ...(repoFullName ? { repo: repoFullName } : {}),
      attributes: {
        deployment_id: deploymentId,
        status: token,
        ...(environment ? { environment } : {}),
        ...(projectName ? { project_name: projectName } : {}),
      },
      // No target key, so an attempt row never shadows a target lookup.
      keys: [{ keyKind: "deployment_id", keyValue: deploymentId }],
    });
  }

  // No target in the body: still fold the attempt.
  if (!repoFullName || !branch || !environment) return deltas;

  const targetId = canonicalizeVercelTargetId({ repoFullName, branch, environment });
  const targetThing = vercelTargetThing(projectId, branch, environment);

  if (!targetId || !targetThing) return deltas;

  deltas.push({
    thing: targetThing,
    kind: "deployment_target",
    externalId: targetId,
    nativeState: token,
    closureSource: "verified_push",
    ...(url ? { url } : {}),
    repo: repoFullName,
    attributes: {
      deployment_id: deploymentId,
      status: token,
      branch,
      environment,
      ...(projectName ? { project_name: projectName } : {}),
    },
    // Self-key only. A deployment id key here would shadow the attempt.
    keys: [{ keyKind: "deployment_target", keyValue: targetId }],
    // No `providerEventTime`: `client_payload` carries no timestamp and the dispatch has none, so
    // the store orders by receipt time.
  });

  return deltas;
}

/**
 * Fold a verified pull (#1193) into the same attempt and target identities as the dispatch, so push
 * and pull share one target row. The reading names the project that holds the deployment, as
 * `client_payload.project.id` does. Only a pull carries the creation time of the deployment.
 * Re-derives the target id: the canonical form is a runtime fact, not a type.
 */
function reduceVercelPull({ target, reading }: PullPayload): ObjectStateDelta[] {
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
