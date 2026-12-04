# Database & queues

## Database

**Never `db:push` outside local exploration.** Always `db:generate` → `db:migrate`.

`createId(prefix?)` from `packages/db/src/helpers.ts` generates prefixed nanoid IDs (e.g. `createId('usr')` → `usr_abc123`). Use it for all primary keys.

`event_receipts` is the one delivery record for every inbound event source (ADR-0090, ADR-0097). A new source must not add a `<source>_events` table.

A new observation reducer adds its key to `OBSERVATION_REDUCERS` in the change that lands its first write; a provider is never pre-registered.

## Derive row types from the table

A table is the source of its row shape, nullability included. Do not restate it in an interface. Use the named row export (`Document`), `Pick<Document, …>`, `Omit<Document, …>`, or the `New*` insert export. Add a `New<Table>` export when you first need one. A mapper from a row to a wire shape takes the row type as input and declares its own output type (`rowToFact` in `packages/assistant/src/knowledge/facts.ts`).

A derive can change a type with no error. Confirm each case:

- **Untyped `jsonb` is `unknown`.** A mapper that `.parse()`s a jsonb column narrows that field on purpose. Keep its output literal.
- **`numeric` is `string`.** A lookup typed `number` (`fetchPrice` in `packages/ai/src/metering/prices.ts`) is a transform, not a mirror.
- **`.$type<Brand>()` is narrower than `string`.** Confirm that each assignment site still fits.
- **A guard narrowed the nullability.** `selectDueRows` in `packages/assistant/src/automation/tick.ts` skips a row with no `nextRunAt`, so `DueRow.nextRunAt` is `Date`. A derive adds `| null` again.
- **An interface-first schema is the source.** When a schema is annotated against a hand-written interface (`satisfies z.ZodType<Foo>`), `type Foo = z.infer<typeof fooSchema>` makes a circular reference (TS2456). Use `z.infer` only on a plain schema.

## Append-only history (ADR-0107)

Triggers, not GRANT/REVOKE, protect `event_receipts`, `todos` attribution, and `todo_events`, because the app runs on a single database role that legitimately updates these tables. The triggers fire for every role, including the owner. A bypass needs superuser `session_replication_role` or a dropped trigger. FK cascade from a user or todo wipe is the one allowed DELETE path, so owner deletion and test cleanup keep working.
