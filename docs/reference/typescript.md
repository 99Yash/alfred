# TypeScript conventions

- TypeScript is pinned through the workspace catalog and every workspace declaration must use `"typescript": "catalog:"`. Keeping one compiler version avoids duplicate peer-instantiated library types.
- Do not turn on the lint rule `consistent-return`. `noImplicitReturns` knows when a `switch` is exhaustive and when an effect cleanup is optional. The lint rule does not: it reported 99 sites and only 2 were real.
- Before you use or dismiss an unfamiliar library API, read its installed `.d.ts` in `node_modules/.pnpm/*/node_modules/<pkg>/dist/`. Do not guess from old docs or training data.

## `exactOptionalPropertyTypes`

The flag is on for every workspace (#552). `k?: T` means absent or a `T`. `k?: T | undefined` also accepts an explicit `undefined`. Choose one when you declare an optional field.

- Write `k?: T | undefined` when absent and present-`undefined` mean the same thing to every consumer. Examples: a defaulted parameter, a field that a truthiness check guards, React props, and a shape from `z.optional()`.
- Keep `k?: T` when absence has a meaning. The caller then omits the key with a conditional spread: `{ ...(x ? { k: x } : {}) }`. Example: a Drizzle insert binds `NULL` for a present `undefined`, and the column `DEFAULT` for an absent key.
- At a third-party type that you cannot widen (AI SDK call options, Langfuse payloads, Radix or cmdk props, `RequestInit`, BullMQ `JobsOptions`), omit the key with the conditional spread. Do not cast. Do not send `null` to a Langfuse upsert field: an absent key keeps the value, and `null` overwrites it.

## Type-aware lint

[enforced-rules.md](./enforced-rules.md) lists each rule, and the comment above its key in `.oxlintrc.json` tells how to satisfy it. These notes add what the comments do not say.

- `typescript/no-misused-promises`: mark a deliberate fire-and-forget with `() => void run()`. Put the cleanup of a script in a top-level `try` / `finally`, not in `.finally(async …)`.
- `typescript/restrict-template-expressions`: print a value that the compiler types as `never` in an exhaustive `default` with `String(value)`.
- The `no-unsafe-*` rules: give a `.map` callback over SDK values a return type. `Array.isArray` on a `ReadonlyArray` or on `JsonValue` narrows each element to `any`: iterate the typed array, or use a guard that returns `readonly T[]`. JSON text becomes a `JsonValue` through `parseJsonText` or `safeJsonParse`.
- `typescript/require-array-sort-compare`: pass `(a, b) => a - b` for numbers. For strings in code-unit order, pass `(a, b) => (a < b ? -1 : a > b ? 1 : 0)`.
- `typescript/no-unnecessary-condition`: an unparsed assertion type is also an Eden treaty `data` or BullMQ `job.data`. A field that a callback changes during an `await` stays narrowed: read it through a method call.

## The `scripts/` program

`scripts/tsconfig.json` does not extend the base config, and two strictness flags are off on purpose:

| Flag                              | Why                                                                                                                                               | Cost if turned on |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `noImplicitAny: false`            | Pure "annotate every parameter" work that buys none of the shapes this program exists to check. About 60% of it is in the `*.selftest.mjs` files. | **472** errors    |
| `noUncheckedIndexedAccess: false` | Same.                                                                                                                                             | a further **37**  |

Full `strict` over the tree was 529 errors when these costs were measured.

**A new result union in `scripts/` needs a JSDoc `@typedef` or it is unchecked.** `checkJs` widens the `ok` of a fresh `return {ok: false, …}` / `{ok: true, …, payload}` pair to `boolean`, so nothing narrows. Give the union a `@typedef` with a literal `ok: false` / `ok: true`, plus `@returns`. `baselineEmission` and `loadBaseline` in `check-module-architecture.mjs` and `specifierKind` in `oxlint-config.mjs` are the worked examples.
