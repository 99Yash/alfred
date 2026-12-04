# Replicache

Client mutators are registered in `packages/sync/src/mutators/index.ts`. Server mutators are registered in `packages/http/src/sync/write/index.ts`, and fetchers in `packages/http/src/sync/read/index.ts`.

## Adding a new synced entity

Add one entry to `SYNC_MODEL` in `packages/sync/src/sync-model.ts`, with its read schema from `packages/sync/src/schemas.ts`. The typed registries then make each missing client mutator schema, server mutator row, and `ENTITY_FETCHERS` fetcher a compile error.

- **Server mutator.** Write against the supplied `tx` (so it commits inside the push handler's outer transaction) and bump `row_version`.
- **Fetcher.** `versionQuery` and `loadQuery` must share one membership. For an unbounded set, share one small predicate. For an ordered limited set, share one visible subquery that owns the user guard, the order and the limit, and let both stages join to it. Apply the changed-id restriction _outside_ that shared set: inside the limit, changed ids would push visible rows out of the bounded set and give the two stages different memberships. When membership is decided in JS, add to `versionQuery` only the columns that test reads. Alias a non-`id` column to the model's identity name (`emailTriage.sourceThreadId` → `threadId`).
