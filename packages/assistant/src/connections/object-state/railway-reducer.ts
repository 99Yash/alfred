import { canonicalizeRailwayTargetId, type FactHandler, integrationEntry } from "@alfred/contracts";
import { declaredRegistrableDomain, thingKey } from "@alfred/contracts/thing-key";
import type { ObjectStateEvent, RailwayPullEvent } from "./events";
import { attemptCreatedAttribute } from "./fold-rules";
import type { ObjectStateDelta } from "./store";

/**
 * The handler version of each fact of this reducer (ADR-0141 decision 1). Increase the version when
 * the same input gives a different fact.
 */
export const RAILWAY_STATE_REDUCER = {
  name: "railway-object-state",
  version: 3,
} as const satisfies FactHandler;

/**
 * The domain of a Railway key with no URL: the `domain` of the registry entry (ADR-0122 decision 3c,
 * amendment 2026-12-11).
 */
const RAILWAY_DOMAIN = declaredRegistrableDomain(integrationEntry("railway").domain);

export function railwayTargetThing({
  projectId,
  serviceId,
  environmentId,
}: RailwayPullEvent["payload"]["target"]) {
  return thingKey({
    domain: RAILWAY_DOMAIN,
    scope: { project: projectId },
    id: [serviceId, environmentId],
  });
}

/**
 * Railway reducer (#1094). Pure. Folds a verified pull into an attempt delta plus a target delta
 * (`projectId/serviceId/environmentId`), which closes by succession. The pull minter is the only
 * producer. Unproven input folds nothing (ADR-0048-D).
 */
export function reduceRailwayEvent({
  payload: { target, reading },
}: Extract<ObjectStateEvent, { provider: "railway" }>): ObjectStateDelta[] {
  const token = reading.status;
  const deploymentId = reading.attemptId;

  if (!deploymentId) return [];

  const { projectId, serviceId, environmentId } = target;
  const targetId = canonicalizeRailwayTargetId({ projectId, serviceId, environmentId });
  const url = reading.url;

  // A deployment and a target are keyed by their ids in the scope of the project (ADR-0122
  // decision 3c). No key drops that delta only, because each delta has its own key.
  const scope = { project: projectId };
  const attemptThing = thingKey({ domain: RAILWAY_DOMAIN, scope, id: [deploymentId] });
  const targetThing = railwayTargetThing(target);
  const deltas: ObjectStateDelta[] = [];

  if (attemptThing) {
    deltas.push({
      thing: attemptThing,
      kind: "deployment_attempt",
      externalId: `deployment:${deploymentId}`,
      nativeState: token,
      closureSource: "verified_pull",
      attributes: {
        deployment_id: deploymentId,
        status: token,
      },
      // No `providerEventTime`: Railway gives only the creation time of the deployment, not the time
      // of this status. The target keeps it as `attempt_created`, to order its attempts.
      // No target key, so an attempt row never shadows a target lookup.
      keys: [{ keyKind: "deployment_id", keyValue: deploymentId }],
    });
  }

  if (targetId && targetThing) {
    deltas.push({
      thing: targetThing,
      kind: "deployment_target",
      // Only the target has the name. An attempt is history, so the name does not find it.
      title: reading.targetName,
      externalId: targetId,
      nativeState: token,
      closureSource: "verified_pull",
      url: url ?? undefined,
      attributes: {
        deployment_id: deploymentId,
        status: token,
        provider_status: reading.providerStatus,
        ...(projectId ? { project_id: projectId } : {}),
        ...(serviceId ? { service_id: serviceId } : {}),
        ...(environmentId ? { environment_id: environmentId } : {}),
        ...attemptCreatedAttribute(deploymentId, reading.attemptCreatedAt),
      },
      // Self-key only. A deployment id key here would shadow the attempt.
      keys: [{ keyKind: "deployment_target", keyValue: targetId }],
    });
  }

  return deltas;
}
