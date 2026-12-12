import { canonicalizeRailwayTargetId } from "@alfred/contracts";
import { registrableDomain, thingKey } from "@alfred/contracts/thing-key";
import { RAILWAY_MCP_ENDPOINT_HREF } from "../mcp/constants";
import type { ObjectStateEvent } from "./events";
import type { ObjectStateDelta } from "./store";

/**
 * The domain of a Railway key. Railway has no URL key and no `domain` on its registry entry, and
 * its reads go through its MCP server, so the domain is the endpoint domain of that server
 * (ADR-0122 decision 3c, amendment 2026-12-11).
 */
const RAILWAY_DOMAIN = registrableDomain(new URL(RAILWAY_MCP_ENDPOINT_HREF).hostname);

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
  const providerEventTime = reading.providerEventTime;
  const url = reading.url;

  // A deployment and a target are keyed by their ids in the scope of the project (ADR-0122
  // decision 3c). No project drops both.
  const attemptThing = RAILWAY_DOMAIN
    ? thingKey({ domain: RAILWAY_DOMAIN, scope: projectId, id: deploymentId })
    : null;

  if (!attemptThing) return [];

  const attempt: ObjectStateDelta = {
    thing: attemptThing,
    kind: "deployment_attempt",
    externalId: `deployment:${deploymentId}`,
    nativeState: token,
    closureSource: "verified_pull",
    attributes: {
      deployment_id: deploymentId,
      status: token,
    },
    // No target key, so an attempt row never shadows a target lookup.
    keys: [{ keyKind: "deployment_id", keyValue: deploymentId }],
  };

  const targetThing = RAILWAY_DOMAIN
    ? thingKey({ domain: RAILWAY_DOMAIN, scope: projectId, id: `${serviceId}/${environmentId}` })
    : null;

  if (!targetId || !targetThing) return [attempt];

  const targetDelta: ObjectStateDelta = {
    thing: targetThing,
    kind: "deployment_target",
    externalId: targetId,
    nativeState: token,
    closureSource: "verified_pull",
    url: url ?? undefined,
    attributes: {
      deployment_id: deploymentId,
      status: token,
      ...(projectId ? { project_id: projectId } : {}),
      ...(serviceId ? { service_id: serviceId } : {}),
      ...(environmentId ? { environment_id: environmentId } : {}),
    },
    // Self-key only. A deployment id key here would shadow the attempt.
    keys: [{ keyKind: "deployment_target", keyValue: targetId }],
    ...(providerEventTime ? { providerEventTime } : {}),
  };

  return [attempt, targetDelta];
}
