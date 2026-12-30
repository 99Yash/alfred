import { isIndexable } from "@alfred/contracts";

/** The fields our classifiers read off a pg error or its Drizzle wrapper. */
export interface PgErrorLike {
  code?: string;
  constraint?: string;
  message?: string;
  cause?: unknown;
}

/**
 * Walk the `.cause` chain. Drizzle's `DrizzleQueryError` has no `.code`;
 * the pg `DatabaseError` with `code` sits on `.cause`.
 * Uses `isIndexable`, because `isRecord` rejects class instances. `maxDepth` stops a cause cycle.
 */
export function* pgErrorChain(err: unknown, maxDepth = 5): Generator<PgErrorLike> {
  let cur: unknown = err;

  for (let depth = 0; depth < maxDepth && isIndexable(cur); depth++) {
    yield cur;
    cur = Reflect.get(cur, "cause");
  }
}

export const PG_UNIQUE_VIOLATION = "23505";

export function isUniqueViolation(err: unknown): boolean {
  for (const e of pgErrorChain(err)) {
    if (e.code === PG_UNIQUE_VIOLATION) return true;
  }

  return false;
}

/** The unique index a 23505 hit, or `null`. Lets a table with two unique indexes tell them apart. */
export function uniqueViolationConstraint(err: unknown): string | null {
  for (const e of pgErrorChain(err)) {
    if (e.code === PG_UNIQUE_VIOLATION) return e.constraint ?? null;
  }

  return null;
}

/**
 * The failures that say nothing about the write itself: a serialization failure, a deadlock, and a
 * lock that was not available. The same transaction can succeed when it runs again.
 */
const PG_RETRYABLE_CODES: ReadonlySet<string> = new Set(["40001", "40P01", "55P03"]);

export function isRetryableTransactionError(err: unknown): boolean {
  for (const e of pgErrorChain(err)) {
    if (e.code !== undefined && PG_RETRYABLE_CODES.has(e.code)) return true;
  }

  return false;
}
