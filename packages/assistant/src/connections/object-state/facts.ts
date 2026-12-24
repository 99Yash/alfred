import {
  canonicalJson,
  type FactEvidence,
  type FactHandler,
  type FactPayload,
  type FactRun,
  factPayloadSchema,
  jsonObjectSchema,
  type ObjectVocabulary,
  type ObservationInsertInput,
  parseStoredSourceAccount,
  parseStoredSourceIdentity,
  type SourceAccount,
  type SourceIdentity,
  toRecord,
} from "@alfred/contracts";
import { appendObservationFamilyMemberInTx } from "@alfred/assistant/observations";
import type { DbTransaction } from "@alfred/db";
import { sha256Canonical } from "@alfred/db/hash";
import { type IntegrationObject, integrationObjects, observations } from "@alfred/db/schemas";
import { logger } from "@alfred/logging";
import { eq } from "drizzle-orm";
import type { DeliveryInstant } from "./delivery-instant";
import type { HeldState } from "./fold-rules";
import type { ObjectStateDelta } from "./store";

/**
 * The fact rows of the object-state fold (ADR-0122 decision 2, ADR-0141 decision 1). A fact is one
 * statement of one source about one thing. The store writes it in the transaction of the fold, also
 * when a guard refuses it: the source said it, and event-time order can need it later.
 *
 * A statement that repeats the fact of the current state writes no row (ADR-0122 decision 2). Then
 * only `state_delivered_at` shows the new read.
 */

/** The row under its lock, with `state_delivered_at` at microsecond precision. */
export type LockedObjectRow = IntegrationObject & {
  stateDeliveredAtExact: DeliveryInstant | null;
};

export interface StoredFact {
  id: string;
  payload: FactPayload;
}

/** What the caller of the fold knows about one statement. */
export interface FactProvenance {
  source: SourceIdentity;
  account: SourceAccount;
  evidence: FactEvidence | null;
  handler: FactHandler;
  run: FactRun;
}

const VIA_BY_CLOSURE_SOURCE = {
  verified_push: "push",
  verified_pull: "read",
} as const satisfies Record<ObjectStateDelta["closureSource"], FactPayload["via"]>;

export function factOfDelta(
  vocabulary: ObjectVocabulary,
  delta: ObjectStateDelta,
  statement: Pick<HeldState, "eventTime"> & { observedAt: DeliveryInstant },
  provenance: FactProvenance,
): FactPayload {
  // The parse refuses a push with no receipt.
  return factPayloadSchema.parse({
    thing: delta.thing && { domain: delta.thing.domain, key: delta.thing.key },
    object: { vocabulary, kind: delta.kind, externalId: delta.externalId },
    nativeState: delta.nativeState,
    title: delta.title ?? null,
    url: delta.url ?? null,
    repo: delta.repo ?? null,
    attributes: delta.attributes ?? {},
    eventTime: statement.eventTime?.toISOString() ?? null,
    observedAt: statement.observedAt,
    via: VIA_BY_CLOSURE_SOURCE[delta.closureSource],
    ...provenance,
  });
}

/** The state of a row that no fact explains, as one fact with only the provenance that it stores. */
function migratedFactOfRow(row: LockedObjectRow): FactPayload {
  return {
    thing: row.domain !== null && row.key !== null ? { domain: row.domain, key: row.key } : null,
    object: { vocabulary: row.provider, kind: row.kind, externalId: row.externalId },
    nativeState: row.nativeState,
    stateCategory: row.stateCategory,
    title: row.title,
    url: row.url,
    repo: row.repo,
    attributes: jsonObjectSchema.parse(toRecord(row.attributes)),
    eventTime: row.providerEventAt?.toISOString() ?? null,
    observedAt: row.stateDeliveredAtExact,
    via: "migrated",
    source: parseStoredSourceIdentity(row),
    account: parseStoredSourceAccount(row),
    evidence: null,
    handler: null,
    run: null,
  };
}

/** The words of a fact and who said them, without the receipt, the time of the read, and the run. */
function statementOf(fact: FactPayload): string {
  const { thing, object, nativeState, title, url, repo, attributes, eventTime } = fact;

  return canonicalJson({
    thing,
    object,
    nativeState,
    title,
    url,
    repo,
    attributes,
    eventTime,
    source: fact.source,
    account: fact.account,
  });
}

/**
 * True when `next` says what the fact of the current state says. The source and the account count,
 * because the row names both. A migrated fact is never repeated: the first real statement after it
 * brings the receipt that it does not have.
 */
export function repeatsFact(current: FactPayload, next: FactPayload): boolean {
  return current.via !== "migrated" && statementOf(current) === statementOf(next);
}

/**
 * True when the row still holds the state that its fact set. A row that an older server wrote after
 * the fact fails this. A repeated statement by that server passes, and it loses only the time.
 */
export function rowHoldsFact(row: IntegrationObject, fact: FactPayload): boolean {
  const attributes = toRecord(row.attributes);

  return (
    row.nativeState === fact.nativeState &&
    (fact.via !== "migrated" || row.stateCategory === fact.stateCategory) &&
    (fact.title === null || row.title === fact.title) &&
    (fact.url === null || row.url === fact.url) &&
    (fact.repo === null || row.repo === fact.repo) &&
    (fact.eventTime === null ||
      row.providerEventAt?.getTime() === new Date(fact.eventTime).getTime()) &&
    canonicalJson([parseStoredSourceIdentity(row), parseStoredSourceAccount(row)]) ===
      canonicalJson([fact.source, fact.account]) &&
    Object.entries(fact.attributes).every(
      ([name, value]) => canonicalJson(attributes[name] ?? null) === canonicalJson(value),
    )
  );
}

function factInsert(args: {
  userId: string;
  familyKey: string;
  fact: FactPayload;
  /** For a migrated row with no time of its own. */
  fallbackTime: Date;
}): ObservationInsertInput {
  const { userId, familyKey, fact, fallbackTime } = args;
  const { run: _run, ...evidence } = fact;
  const { vocabulary, kind, externalId } = fact.object;
  const at = fact.eventTime ?? fact.observedAt;

  return {
    userId,
    source: "object_state",
    kind: "fact",
    // The time that orders the facts (ADR-0141 decision 8), at millisecond precision.
    occurredAt: at === null ? fallbackTime : new Date(at),
    familyKey,
    // The run is out of the hash, so a retried fold of one receipt gives one fact.
    evidenceHash: sha256Canonical(evidence),
    subjectIdentity: {
      kind: "integration_object_key",
      value: `${vocabulary}:${kind}:${externalId}`,
    },
    payload: fact,
    // The column has no NULL. `payload.handler` tells that a migrated fact has no handler.
    reducerVersion: fact.handler?.version ?? 1,
  };
}

/** Append one fact, and return its id. A retried fold of one receipt returns the first fact. */
export async function appendFact(
  tx: DbTransaction,
  args: { userId: string; familyKey: string; fact: FactPayload },
): Promise<string> {
  const { observation } = await appendObservationFamilyMemberInTx(
    factInsert({ ...args, fallbackTime: new Date() }),
    tx,
  );

  return observation.id;
}

/**
 * Point a row at a fact with no other change. `updated_at` stays: the pull rotation reads a later
 * `updated_at` as a push.
 */
export async function setStateFact(
  tx: DbTransaction,
  objectId: string,
  stateFactId: string,
): Promise<void> {
  await tx
    .update(integrationObjects)
    .set({ stateFactId, updatedAt: integrationObjects.updatedAt })
    .where(eq(integrationObjects.id, objectId));
}

/** A stored fact, or `null` when this build cannot read its payload. */
export function parseStoredFact(row: { id: string; payload: unknown }): StoredFact | null {
  const parsed = factPayloadSchema.safeParse(row.payload);

  if (parsed.success) return { id: row.id, payload: parsed.data };
  logger.warn({ factId: row.id }, "[object-state] a fact row does not parse");

  return null;
}

/**
 * The fact that explains the current state of a locked row. When the row has none, or it no longer
 * holds that fact, an older server wrote the row. Then this appends a `migrated` fact for the state
 * as it is, before the caller changes the row.
 */
export async function ensureStateFact(
  tx: DbTransaction,
  row: LockedObjectRow,
  familyKey: string,
): Promise<{ fact: StoredFact; migrated: boolean }> {
  if (row.stateFactId !== null) {
    const [stored] = await tx
      .select({ id: observations.id, payload: observations.payload })
      .from(observations)
      .where(eq(observations.id, row.stateFactId))
      .limit(1);

    const current = stored ? parseStoredFact(stored) : null;

    if (current && rowHoldsFact(row, current.payload)) return { fact: current, migrated: false };
  }

  const payload = migratedFactOfRow(row);

  const { observation } = await appendObservationFamilyMemberInTx(
    factInsert({ userId: row.userId, familyKey, fact: payload, fallbackTime: row.validFrom }),
    tx,
  );

  await setStateFact(tx, row.id, observation.id);

  return { fact: { id: observation.id, payload }, migrated: true };
}
