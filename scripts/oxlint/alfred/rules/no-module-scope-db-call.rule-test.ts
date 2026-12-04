import { RuleTester } from "oxlint/plugins-dev";

import { noModuleScopeDbCallRule } from "./no-module-scope-db-call.ts";

// The spec of `no-module-scope-db-call`: a call of `db()` from `@alfred/db` runs inside a
// function. A call while the module loads opens the pg pool on import.
//
// `pnpm check:oxlint-plugin` drives each `invalid` case through the root `.oxlintrc.json`.

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });

const atLoad = (name: string) => ({ messageId: "moduleScopeDb", data: { name } });

tester.run("alfred/no-module-scope-db-call", noModuleScopeDbCallRule, {
  valid: [
    {
      name: "a call inside a function declaration",
      code: "import { db } from '@alfred/db'; export async function read() { return db().select(); }",
    },
    {
      name: "a call inside an arrow at module scope",
      code: "import { db } from '@alfred/db'; export const read = () => db().select();",
    },
    {
      name: "a call inside a method",
      code: "import { db } from '@alfred/db'; export class Store { read() { return db().select(); } }",
    },
    {
      name: "a call in an instance field, which runs at construction",
      code: "import { db } from '@alfred/db'; export class Store { handle = db(); }",
    },
    {
      name: "a db() that is not the @alfred/db import",
      code: "function db() { return 1; } export const value = db();",
    },
    {
      name: "a type-only import",
      code: "import type { db } from '@alfred/db'; export type Db = ReturnType<typeof db>;",
    },
  ],
  invalid: [
    {
      name: "a module-level const",
      code: "import { db } from '@alfred/db'; export const pool = db();",
      errors: [atLoad("db")],
    },
    {
      name: "a call nested in an object literal",
      code: "import { db } from '@alfred/db'; export const deps = { handle: db() };",
      errors: [atLoad("db")],
    },
    {
      name: "a call nested in an argument",
      code: "import { db } from '@alfred/db'; function wrap(x: unknown) { return x; } export const wrapped = wrap(db());",
      errors: [atLoad("db")],
    },
    {
      name: "a renamed import",
      code: "import { db as database } from '@alfred/db'; export const pool = database();",
      errors: [atLoad("database")],
    },
    {
      name: "a static class field",
      code: "import { db } from '@alfred/db'; export class Store { static handle = db(); }",
      errors: [atLoad("db")],
    },
    {
      name: "a call before the import in source order",
      code: "export const pool = db(); import { db } from '@alfred/db';",
      errors: [atLoad("db")],
    },
  ],
});
