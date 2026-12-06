/**
 * Typed transition tables for the status machines.
 *
 * A table maps each status to the statuses that one write may move it to. A terminal status maps
 * to `[]`. Declare a table `as const satisfies TransitionTable<Status>`, so a new status with no
 * row does not compile. The table is the statement of the legal moves: a writer reads it through
 * the helpers below, and does not repeat its own list of source statuses.
 */

export type TransitionTable<S extends string> = { readonly [From in S]: readonly S[] };

/** The statuses that `T` lets move to a member of `To`. */
export type TransitionSource<T extends TransitionTable<string>, To extends string> = {
  [From in keyof T & string]: To extends T[From][number] ? From : never;
}[keyof T & string];

/** True when `table` lets one write move `from` to `to`. */
export function canTransition<S extends string>(
  table: TransitionTable<S>,
  from: S,
  to: S,
): boolean {
  return table[from].includes(to);
}

/** True when `table` lets `from` move to `to`. Private: its false branch is unsound for a union `To`. */
function isTransitionSource<T extends TransitionTable<string>, To extends string>(
  table: T,
  from: string,
  to: To,
): from is TransitionSource<T, To> {
  return canTransition<string>(table, from, to);
}

/** `from` when `table` lets it move to `to`, else `undefined`. The result narrows `from`. */
export function transitionSource<T extends TransitionTable<string>, To extends string>(
  table: T,
  from: keyof T & string,
  to: To,
): TransitionSource<T, To> | undefined {
  return isTransitionSource(table, from, to) ? from : undefined;
}

/**
 * Every status that `table` lets move to `to`, in table order. A compare-and-set write puts it in
 * its `WHERE status IN (...)` guard.
 */
export function transitionSources<T extends TransitionTable<string>, To extends string>(
  table: T,
  to: To,
): readonly TransitionSource<T, To>[] {
  return Object.keys(table).filter((from) => isTransitionSource(table, from, to));
}

/**
 * One move that `table` allows, checked at compile time: `to` must be in the row of `from`.
 * A writer with a fixed source status reads `from` for its guard and `to` for its write.
 */
export function transition<
  T extends TransitionTable<string>,
  From extends keyof T & string,
  To extends T[From][number],
>(_table: T, from: From, to: To) {
  return { from, to } as const;
}
