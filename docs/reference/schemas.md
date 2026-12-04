# Schema placement — where runtime validators live

A zod schema is the source-of-truth type: its `z.infer` is the type that every consumer compiles against. So the schema belongs to the module that owns that contract. Placement follows consumer need, not file type:

| The question that decides it                           | Home                                                        | Example                                       |
| ------------------------------------------------------ | ----------------------------------------------------------- | --------------------------------------------- |
| Must browser and server agree on this shape?           | `@alfred/contracts`, split by domain file                   | `briefing.ts`, `events.ts`, `tool-schemas.ts` |
| Is this a synced Replicache read model or mutator arg? | `@alfred/sync` (`src/schemas.ts` holds the shared registry) | `syncedNoteSchema`, `factValueSchema`         |
| Is this a provider's wire shape?                       | The owning integration client                               | `google/gmail.ts`, `vercel/oauth.ts`          |
| Does code look schemas up by name across features?     | A registry table next to the dispatcher                     | `TOOL_INPUT_SCHEMAS`                          |
| None of these - one feature parses one payload         | Colocate with the parser that owns the boundary             | `valueRangeSchema` in `sheets.ts`             |

Do not introduce a per-package grab-bag `schemas.ts`. Grouping by syntax
("it is a zod schema") instead of by domain recreates the junk-drawer problem:
no front door, high-traffic merges, and contract split from owner. A package
level schema module is earned by a registry need (that is why sync has one),
never by convention.

## Colocate the schema with its type, caps, and minting logic

- Keep the schema, its `z.infer` type and the caps that its bounds enforce in the owning domain file. `briefing-constants.ts` is the model: `briefingHourSchema` with `BriefingHour` and its 0–23 bounds. Do not split them into `schemas.ts`, `types.ts` and `constants.ts`: a cap change then touches three files.
- The result that a verb mints lives with that verb. `searchContext` in `packages/assistant/src/context-search/search.ts` owns `ContextSearchResult`.
- A provisional shape stays with its owning module until a second boundary must agree on it. Then it moves to `@alfred/contracts`. `EvidenceCard` moved when source adapters, the packer and the `system.search_context` tool all had to agree on it.
- Contracts hold the meaning of a shape, not the judgement of one reader. `SourceManifest` and its fact-level helpers are in `packages/contracts/src/source-manifest.ts`. The ranking weights stay in `context-search/rank.ts`, and the trust predicate `isTrustedRetrievalSource` stays in `context-search/manifest.ts`, until a second reader across a boundary must agree on it.

Deletion test: when you delete the owner file, the shape must go with it. A shape that survives in `types.ts`, `schemas.ts` or `constants.ts` was in the wrong file.

## One owner, consumers derive

A shape that two packages must agree on has one owning schema.

- A variant comes from `.pick()`, `.omit()` or `.extend()` on the owner. Do not restate a `z.object`.
- A producer returns the `z.infer` type of the owner, or uses `satisfies z.ZodType<...>`. `readIntegrationStatus` in `packages/assistant/src/connections/availability.ts` returns `IntegrationStatus`. A field that the producer renames then fails `tsc`.
- A literal type that is deliberately not the source shape is correct, such as the `Synced*` read models. Say in one comment why the type is not derived.

A copy checker cannot separate a correct projection from drift, so compile-time pins carry this rule.

## Derive a runtime schema from a table

When a runtime boundary validates the same select, insert or update shape as a Drizzle table, derive the base validator from the table with `drizzle-zod`. `userPreferenceInsertSchema` in `packages/db/src/schema/memory.ts` and `setPreferenceArgsSchema` in `packages/assistant/src/settings/preferences.ts` are the model.

- Refine scalar business rules at the boundary (`min`, `max`, formats).
- Override a `jsonb` field with its contract-owned zod schema. `.$type<T>()` informs TypeScript but does not validate at runtime.
- When one `jsonb` column holds a different shape per row kind, `$type` the union of the `z.input` types of the arms. Read through the arm that the discriminator column selects, as `documents.metadata` does.
- When writers merge keys into a `jsonb` column over time (`jsonb_set`, `||`), read it with `parsePersistedMetadata(schema, raw)`: a bad key reads as absent and the rest of the row survives. `integration_credentials.metadata` keeps the wide `$type<JsonObject>`, because each reader knows its provider (`parseGoogleCredentialMetadata`, `readVercelTeamId`).
- `agent_runs.metadata` holds one shape per `workflow_slug` and is written once. `createRun` parses it with the `metadataSchema` of the workflow and refuses the run on a failure. Read a stored row with `readChatTurnRunMetadata` (lenient per key) or `readSubAgentMetadata` (strict, `null` for the whole value).
- Read Gmail `documents.raw` with `parseStoredGmailMessage`. It is all-or-nothing: it returns `null` for a row that it rejects.
- `satisfies` against a `looseObject` input does not catch a misspelled optional key or an extra key. So `{}` compiles against `GmailIngestionStateInput`, and so does a literal that spells `historyId` as historyID. A closed write object beside the loose read is a follow-up.
- Do not generate a wire DTO or a Replicache model from a table because the fields overlap. Those schemas reshape, redact, rename or serialize rows on purpose, and they stay contracts with explicit mappers.
- A generated select schema describes a complete row. For a partial query projection, derive a matching `.pick(...)` or validate the owning DTO.

`pnpm schemas` lists every schema binding. It is a discovery aid, not a gate.

## Naming

Exported boundary schemas end in `Schema`; registries pluralize
(`...Schemas`). Keep the name derived from the domain role
(`integrationSlugSchema`) rather than from the mechanics of the parse chain -
the name should say what the shape means, not how it was built.

## Effect Schema

`effect/Schema` is declined for now. Zod 4 already gives JSON Schema generation and the Standard Schema interface. The payoffs of Effect Schema (codecs as values, typed error channels) compound only inside the Effect runtime. Take one idea from it: when a parse seam exists, mint a brand with `z.string().refine(...).brand("Iana")`, not with a hand-written cast.

Revisit only for a concrete driver: measured web-bundle pressure from zod, a second consumer that needs Standard Schema at boundaries, or a second Effect module with a parse boundary. ADR-0114 uses the Effect runtime in one file, the MCP connection manager, which parses no external data.
