# Alfred oxlint rules

Alfred's own oxlint JS plugin. These rules are first-party source: we write and
own them, and they are linted and type-checked like other repo source. That is
the difference from `../anti-slop/`, which is a vendored copy of a third-party
plugin.

[gate-design.md](../../../docs/reference/gate-design.md) tells when a rule
belongs here and not in `scripts/consolidation-rules.mjs`.
[enforced-rules.md](../../../docs/reference/enforced-rules.md#lint-rules-alfred-plugin)
lists the rules. Each rule's doc comment in `rules/<rule-id>.ts` is its spec.

## Layout

- Keep the `rules` object in `index.ts` sorted by key.
- `shared/` holds AST helpers only when a second rule needs them. Do not import
  from `../anti-slop/`: it is vendored, so copy a small helper instead.
- A rule that replaces a consolidation gate keeps that gate's file scope by
  returning `inGateScope(context.filename, context.cwd)` from `before()`
  (`shared/scope.ts`). A gate that also had per-rule `owners` keeps them as a
  closed `OWNERS` set in the rule's own source, each with its reason, and
  returns `inGateScopeExcept(context.filename, context.cwd, OWNERS)` instead.

## How a rule lands

`pnpm check:oxlint-plugin` fails until the rule has fixtures, an entry in
`index.ts`, and an `error` entry in the root `.oxlintrc.json`. Pay down real
violations in a separate change first, then register the rule at `error`.
