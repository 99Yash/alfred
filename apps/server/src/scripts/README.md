# Server Operations Scripts

This folder is the operator command module for `apps/server`. The folder names (`dry-runs/`, `ops/`, `probes/`, `qa/`, `smokes/`) state the categories. Retired backfills and repairs live in the gitignored `archive/scripts/`.

A `*-committed.ts` script is dry by default and requires `--commit` before it writes.

Run a script locally from `apps/server`:

```bash
pnpm exec tsx --env-file=.env src/scripts/smokes/smoke-triage.ts
```

If a script must run in the production image, add it as an explicit entry in
`apps/server/tsdown.config.ts`; most local smokes do not need bundle entries.
The image has no `tsx`, so run the bundle with `node dist/scripts/<category>/<name>.js`.
