import { getObjectKindDef, isObjectVocabulary, type ObjectVocabulary } from "@alfred/contracts";
import { parseStoredThingKey } from "@alfred/contracts/thing-key";
import { sha256Hex } from "@alfred/db/hash";
import {
  type IntegrationObject,
  integrationObjects,
  stableObjectIdPredicate,
} from "@alfred/db/schemas";
import { and, eq, sql } from "drizzle-orm";
import type { ObjectStateDelta } from "./store";

/** The rest of a family key is a hex digest, which also names the subject of each fact. */
export const FACT_FAMILY_PREFIX = "fact:";

/** The part of a delta that names its row. A stored row has the same three values. */
type RowName = Pick<ObjectStateDelta, "thing" | "kind" | "externalId">;

/** Derive the lock, its order, the conflict target and the fact family from the same columns. */
export function rowIdentity(userId: string, vocabulary: ObjectVocabulary, name: RowName) {
  const { thing, kind, externalId } = name;
  const t = integrationObjects;
  const stable = getObjectKindDef(vocabulary, kind)?.stableExternalId;

  if (!thing && !stable) throw new Error("[object-state] missing row identity");

  const parts =
    thing && !stable
      ? ([
          [t.domain, thing.domain],
          [t.key, thing.key],
        ] as const)
      : ([
          [t.provider, vocabulary],
          [t.kind, kind],
          [t.externalId, externalId],
        ] as const);

  const order = parts.flatMap(([column, value]) => [column.name, value]);

  return {
    order,
    /**
     * The fact family of the row: one family for each row (ADR-0122 decision 2). A stable id keeps
     * one family when the URL of the thing changes. It is a hash, because a thing key can be longer
     * than a family key. Migration 0206 builds the same text in SQL, so do not change this form.
     */
    familyKey: `${FACT_FAMILY_PREFIX}${sha256Hex(order.join("\u001f"))}`,
    predicate: sql`${eq(t.userId, userId)} and ${and(...parts.map(([column, value]) => eq(column, value)))}`,
    conflict: {
      target: [t.userId, ...parts.map(([column]) => column)],
      ...(stable ? { where: stableObjectIdPredicate } : {}),
    },
  };
}

/** The fact family of a stored row. `null` when no vocabulary of this build holds the row. */
export function storedRowFamilyKey(row: IntegrationObject): string | null {
  if (!isObjectVocabulary(row.provider)) return null;

  return rowIdentity(row.userId, row.provider, {
    thing: parseStoredThingKey(row),
    kind: row.kind,
    externalId: row.externalId,
  }).familyKey;
}
