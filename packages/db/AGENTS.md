# Alfred DB Guidance

`@alfred/db` owns the database schema, migrations, connections, and database-level helpers. See [database conventions](../../docs/reference/database.md).

## Row Types

- Export a named `$inferSelect` type for each table and consume it with `Pick`/`Omit` rather than restating columns or importing a table value for type-only use.
- A mapper can narrow an untyped `jsonb` value on purpose. Its output contract is not a duplicate of the row type.

## Raw Values

- Use `.$type<T>()` on a `jsonb` column only when the database can guarantee that shape. Otherwise keep `unknown` and validate at the owning mapper. A column that a raw SQL merge (`jsonb_set`, `||`) writes, or that holds old rows of a different shape, gets no `$type`. Check its Drizzle insert literals with `satisfies <Input>`, as `ingestion_state.state` does (see [schemas](../../docs/reference/schemas.md)).
- Treat the result of raw `db().execute(...)` calls as `unknown`; read rows with `rowsFromExecute(result, schema)` and a zod schema next to the query, never a cast. Raw rows skip Drizzle's column mappers, so timestamps and `numeric`/`bigint` values arrive as text. Use `createExecuteRowSchema(table)` for whole-table rows.

## Migrations

- Change schemas with `db:generate` then `db:migrate`. Never use `db:push` outside local exploration.
- Review the generated SQL and keep the migration ledger. Do not change production state outside a migration.
