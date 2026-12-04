# Alfred Sync Guidance

`@alfred/sync` owns the browser-safe Replicache protocol surface: key construction, synced read-model schemas and inferred types, client mutator argument schemas, and client mutators. See the [Replicache reference](../../docs/reference/replicache.md).

- Replicache models go here. Other browser-safe cross-boundary schemas go in `@alfred/contracts`.
- Define each synced read model with a schema and derive its type. Keep its key format and `rowVersion` contract stable.
- Register client mutators and their argument schemas together. The matching server mutator must validate the same contract and run inside the push transaction.
- Key prefixes, mutator names, and serialized shapes are persisted protocol. Change them on the client and the server together, with a migration when existing browser data needs one.
