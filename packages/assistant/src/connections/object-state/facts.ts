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
import { and, eq } from "drizzle-orm";
import { type DeliveryInstant, deliveryInstantSchema } from "./delivery-instant";
import type { HeldState } from "./fold-rules";
import { FACT_FAMILY_PREFIX } from "./row-identity";
import type { ObjectStateDelta } from "./store";

/**
 * The fact rows of the object-state fold (ADR-0122 decision 2, ADR-0141 decision 1). A fact is one
 * statement of one source about one thing. The store writes it in the transaction of the fold, also
 * when it repeats the state, and also when a guard refuses it: the source said it, and a later
 * order of the facts can need it. `result` keeps what the fold did with it.
 */

/** A row with `state_delivered_at` at microsecond precision. */
export type ExactObjectRow = IntegrationObject & {
  stateDeliveredAtExact: DeliveryInstant | null;
};

export interface StoredFact {
  id: string;
  payload: FactPayload;
}

/** The row under its lock, with the fact that it names, unparsed. */
export type LockedObjectRow = ExactObjectRow & {
  /** `null` also when a wait for the lock gave the row a newer fact than the statement can see. */
  stateFact: { id: string; payload: unknown } | null;
};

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

/** `result` is the state of the row after the fold, or `null` when a guard refused the statement. */
export function factOfDelta(
  vocabulary: ObjectVocabulary,
  delta: ObjectStateDelta,
  statement: HeldState,
  result: HeldState | null,
  provenance: FactProvenance,
): FactPayload {
  const { title, url, repo, attributes } = statement;

  // The parse refuses a push with no receipt.
  return factPayloadSchema.parse({
    thing: delta.thing && { domain: delta.thing.domain, key: delta.thing.key },
    object: { vocabulary, kind: delta.kind, externalId: delta.externalId },
    nativeState: statement.nativeState,
    title,
    url,
    repo,
    attributes,
    eventTime: statement.eventTime?.toISOString() ?? null,
    observedAt: statement.observedAt,
    via: VIA_BY_CLOSURE_SOURCE[delta.closureSource],
    result: result && {
      stateCategory: result.stateCategory,
      title: result.title,
      url: result.url,
      repo: result.repo,
      attributes: result.attributes,
      eventTime: result.eventTime?.toISOString() ?? null,
    },
    ...provenance,
  });
}

/** The state of a row that no fact explains, as one fact with only the provenance that it stores. */
function migratedFactOfRow(row: ExactObjectRow): FactPayload {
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

/** The state part of a row. */
export function heldStateOf(row: ExactObjectRow): HeldState {
  return {
    stateCategory: row.stateCategory,
    nativeState: row.nativeState,
    title: row.title,
    url: row.url,
    repo: row.repo,
    attributes: jsonObjectSchema.parse(toRecord(row.attributes)),
    observedAt: parseInstant(row.stateDeliveredAtExact),
    eventTime: row.providerEventAt,
  };
}

function parseInstant(value: string | null): DeliveryInstant | null {
  return value === null ? null : deliveryInstantSchema.parse(value);
}

/** The time that a fact gives, in the types of the guards. */
export function factClocks(fact: FactPayload): Pick<HeldState, "observedAt" | "eventTime"> {
  return {
    observedAt: parseInstant(fact.observedAt),
    eventTime: fact.eventTime === null ? null : new Date(fact.eventTime),
  };
}

/** The whole state that a fact gave its row. `null` when a guard refused the fact. */
export function stateSetBy(fact: FactPayload): HeldState | null {
  // A migrated fact is a copy of the whole row.
  const state = fact.via === "migrated" ? fact : fact.result;

  if (state === null) return null;

  return {
    stateCategory: state.stateCategory,
    nativeState: fact.nativeState,
    title: state.title,
    url: state.url,
    repo: state.repo,
    attributes: state.attributes,
    observedAt: parseInstant(fact.observedAt),
    eventTime: state.eventTime === null ? null : new Date(state.eventTime),
  };
}

/** One field that differs: the value of the row, then the value that the facts give. */
export interface FieldDifference {
  field: string;
  stored: unknown;
  replayed: unknown;
}

/**
 * Each field in which a row differs from a state and from the fact that set it. An older server
 * leaves such a row, because it does not know `state_fact_id`.
 */
export function rowDifferences(
  row: ExactObjectRow,
  state: HeldState,
  fact: Pick<FactPayload, "source" | "account">,
): FieldDifference[] {
  const stored = {
    ...heldStateOf(row),
    source: parseStoredSourceIdentity(row),
    account: parseStoredSourceAccount(row),
  };

  const { source, account } = fact;
  const replayed = new Map<string, unknown>(Object.entries({ ...state, source, account }));

  return Object.entries(stored).flatMap(([field, value]) => {
    const other = replayed.get(field);

    return comparable(value) === comparable(other)
      ? []
      : [{ field, stored: value, replayed: other }];
  });
}

function comparable(value: unknown): string {
  return canonicalJson(value instanceof Date ? value.toISOString() : (value ?? null));
}

function factInsert(args: {
  userId: string;
  familyKey: string;
  fact: FactPayload;
  /** For a migrated row with no time of its own. */
  fallbackTime: Date;
}): ObservationInsertInput {
  const { userId, familyKey, fact, fallbackTime } = args;
  const { vocabulary, kind } = fact.object;
  const at = fact.eventTime ?? fact.observedAt;

  return {
    userId,
    source: "object_state",
    kind: "fact",
    // The time that orders the facts (ADR-0141 decision 8), at millisecond precision.
    occurredAt: at === null ? fallbackTime : new Date(at),
    familyKey,
    evidenceHash: evidenceHashOf(fact),
    // The digest of the family, not the external id: the id has no length limit here, and two
    // projects can share one. `payload.object` holds the id. Migration 0206 builds the same text.
    subjectIdentity: {
      kind: "integration_object_key",
      value: `${vocabulary}:${kind}:${familyKey.slice(FACT_FAMILY_PREFIX.length)}`,
    },
    payload: fact,
    // The column has no NULL. `payload.handler` tells that a migrated fact has no handler.
    reducerVersion: fact.handler?.version ?? 1,
  };
}

/**
 * The run and the result are out of the hash. They say what one fold did, and a retried fold of one
 * receipt can find another row. Thus one receipt gives one fact.
 */
function evidenceHashOf(fact: FactPayload): string {
  const { run: _run, ...rest } = fact;

  if (rest.via === "migrated") return sha256Canonical(rest);
  const { result: _result, ...evidence } = rest;

  return sha256Canonical(evidence);
}

/**
 * Append one fact. `retried`: the family has the fact of this receipt, so an earlier fold already
 * decided it. That fold wrote the fact and the state in one transaction, so there is nothing to do.
 */
export async function appendFact(
  tx: DbTransaction,
  args: { userId: string; familyKey: string; fact: FactPayload },
): Promise<{ id: string; retried: boolean }> {
  const { observation, deduped } = await appendObservationFamilyMemberInTx(
    factInsert({ ...args, fallbackTime: new Date() }),
    tx,
  );

  return { id: observation.id, retried: deduped };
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

/** The writes of one family, from its root. `null` when the chain is broken. */
export function inChainOrder<T extends { id: string; supersedes: string | null }>(
  rows: readonly T[],
): T[] | null {
  const next = new Map(rows.map((row) => [row.supersedes, row]));
  const ordered: T[] = [];

  for (let row = next.get(null); row; row = next.get(row.id)) ordered.push(row);

  return ordered.length === rows.length ? ordered : null;
}

/** The fact rows of this store. The replay reads all of them. */
export function isStateFact() {
  return and(eq(observations.source, "object_state"), eq(observations.kind, "fact"));
}

/**
 * The fact that a row names, when it is a fact of the family of the row. The foreign key checks only
 * the id. The lock query and the second read use this one test.
 */
export function isFactOfRow(familyKey: string) {
  return and(
    eq(observations.id, integrationObjects.stateFactId),
    eq(observations.userId, integrationObjects.userId),
    eq(observations.familyKey, familyKey),
    isStateFact(),
  );
}

/**
 * Make sure that a fact explains the state of a locked row. When the row names no fact of its
 * family, or it differs from the state that its fact set, an older server wrote it. Then this
 * appends a `migrated` fact for the state as it is, before the caller changes the row. Returns true
 * when it wrote one.
 */
export async function ensureStateFact(
  tx: DbTransaction,
  row: LockedObjectRow,
  familyKey: string,
): Promise<boolean> {
  if (row.stateFactId !== null) {
    // The lock query joins the fact, so this second read runs only after a wait for the lock, or
    // for a pointer outside the family.
    const stored =
      row.stateFact ??
      (
        await tx
          .select({ id: observations.id, payload: observations.payload })
          .from(integrationObjects)
          .innerJoin(observations, isFactOfRow(familyKey))
          .where(eq(integrationObjects.id, row.id))
          .limit(1)
      )[0];

    const fact = stored ? parseStoredFact(stored)?.payload : undefined;
    const state = fact ? stateSetBy(fact) : null;

    if (fact && state && rowDifferences(row, state, fact).length === 0) return false;
  }

  const { observation } = await appendObservationFamilyMemberInTx(
    factInsert({
      userId: row.userId,
      familyKey,
      fact: migratedFactOfRow(row),
      fallbackTime: row.validFrom,
    }),
    tx,
  );

  await setStateFact(tx, row.id, observation.id);

  return true;
}
