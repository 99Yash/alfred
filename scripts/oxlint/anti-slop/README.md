# Vendored anti-slop rules

A partial vendor of [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop),
an Oxlint plugin of rules that reject low-evidence TypeScript. Upstream states it
is "meant to be vendored, not treated as a fixed npm dependency", so this is a
copy we own, not a dependency we track.

- Upstream commits: `446268e5d15baa968eaec669ff65358d36ae6259` for every rule except
  `require-readable-spacing`, and `c44ef22ca116d0ba62a3ff663a0bd13a3f3fa40b` for
  `require-readable-spacing.ts` plus its vendored `vendor/eslint-stylistic/`
  dependency. The second revision also carries upstream fixes to rules we keep at
  the first; porting those is a separate change.
- `no-runtime-typeof.ts` was ported forward to
  `f2a8e0b9a479f3c7fa75d64ab7341add40eab7e1` ("fix: refine third-party and
  boundary conventions"), with its fixtures. It gained `isExistenceProbe`:
  `typeof x === "undefined"` establishes whether a binding exists, so it does not
  report.
- Upstream license: MIT (see `./LICENSE`; retained because these files are copied,
  not rewritten). `vendor/eslint-stylistic/` carries its own `LICENSE` and
  `UPSTREAM.md` provenance, because the padding rule is vendored from ESLint
  Stylistic rather than written by anti-slop.
- We copy the rules verbatim so future upstream diffs stay reviewable. So
  `pnpm lint` does not lint this directory.
- Plugin API: keep `@oxlint/plugins` on the same minor as `oxlint`. The rules
  import `SourceCode` / `Scope` internals, so a host on an older minor than the
  plugin API can break them.

## What is enforced

[enforced-rules.md](../../../docs/reference/enforced-rules.md#lint-rules-anti-slop-plugin)
lists the rules at `error`, with their scopes and options. The adoption history
is in `docs/research/anti-slop-paydown-2026-09-12.md`.

- `require-safety-comment-for-type-assertion` was removed. All 281 of its
  violations were under the test/eval exemption and 0 were in product source. A
  rule that is enforced on zero files reads as a live invariant while it
  protects nothing.
- `no-unsafe-dictionary-type` exempts the honest-boundary files (canonical
  guards, parser staging buffers, generic row envelopes) and the test, eval and
  script scopes through `overrides` in `.oxlintrc.json`. An honest dynamic
  dictionary is not debt. "Zero `Record<string, unknown>` spellings" is the
  wrong success metric.
- `require-readable-spacing` is the one autofix rule. It inserts blank lines
  only, never removes one, and takes no options: the vendored source is the
  policy.

## Why some rules are not here

Three upstream rules conflict with invariants this repo holds on purpose:

- `no-conditional-empty-object-spread` rejects `...(x ? { x } : {})`. That is
  the idiom `exactOptionalPropertyTypes: true` requires in order to omit an
  optional property rather than set it to `undefined`.
- `no-unknown-parameters` rejects `unknown` inputs. It therefore rejects the
  signature of every boundary validator, such as
  `isPassthroughPreferenceOn(value: unknown)`. A parser whose input is already
  typed has nothing left to prove.
- `no-reflect-get` rejects `Reflect.get`. Here each site is `isIndexable(value)`
  followed by a field read off a **class instance**: a caught `Error`, a
  node-postgres `DatabaseError`, a Drizzle `DrizzleQueryError`. The suggested
  replacement, `getPath`, is built on `isRecord`, which rejects anything whose
  prototype is not `Object.prototype`, so it returns `undefined` for all of them.

`no-shape-in-symbol-names` was dropped in #1149. A case-insensitive substring
ban on `shape` cannot tell the credential `shape` field, which wants a domain
role, from the domain concept `DayShape`. The naming preference is the review
smell `name-for-domain-role`.

Two newer upstream rules are not adopted yet, not rejected on conflict:
`no-array-filter-map` and `no-reduce-accumulator-copy`. Both are performance
rules with their own adoption bar.

## Updating from upstream

To pull a fix, re-copy the specific `rules/<name>.ts`, its fixtures and any
`shared/` module it imports. Update the commit SHA above, then run
`pnpm check:oxlint-plugin`. `pnpm format` owns the formatting of the copy, so a
diff against upstream shows whitespace.
