import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

/**
 * `no-module-scope-db-call`: a call of `db()` from `@alfred/db` runs inside a function, never
 * while the module loads (docs/reference/architecture.md, "API → DB").
 *
 * `db()` opens the shared pg pool. A call at module scope opens the pool on import, so a test, a
 * script or a type read that imports the module needs a live database. The consolidation row
 * `module-scope-db-call` sees a statement that starts at column 0. This rule sees the call where
 * the formatter puts it, for example inside an object literal, an argument, or a static class
 * field.
 *
 * What it flags: a call whose callee is the local name of the `db` import from `@alfred/db`
 * (also renamed, `import { db as database }`), when no function holds the call. A static class
 * field and a static block run at load, so they do not count as a function.
 *
 * What it skips: a call inside any function, method or arrow, and a call in the initializer of an
 * instance field, which runs when the class is constructed. A local function named `db` that is
 * not the import is not a binding of `@alfred/db`, so the rule does not see it.
 */

const SOURCE = "@alfred/db";

const IMPORTED = "db";

const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

/** True when no function holds `node`, so the call runs while the module loads. */
function runsAtModuleLoad(node: ESTree.Node): boolean {
  let child: ESTree.Node = node;
  let current: ESTree.Node | null | undefined = node.parent;

  while (current) {
    if (FUNCTION_TYPES.has(current.type)) return false;

    if (
      (current.type === "PropertyDefinition" || current.type === "AccessorProperty") &&
      !current.static &&
      current.value === child
    ) {
      return false;
    }

    child = current;
    current = current.parent;
  }

  return true;
}

export const noModuleScopeDbCallRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Call `db()` from `@alfred/db` inside a function, not while the module loads.",
    },
    messages: {
      moduleScopeDb:
        "`{{name}}()` runs while the module loads, so the import opens the pg pool and every test, script or type read of this module needs a live database. Call `db()` inside the handler, the worker or the function that runs the query.",
    },
  },
  createOnce(context) {
    let localNames = new Set<string>();
    let identifierCalls: { node: ESTree.CallExpression; name: string }[] = [];

    return {
      before() {
        localNames = new Set<string>();
        identifierCalls = [];

        return true;
      },
      ImportDeclaration(node) {
        if (node.source.value !== SOURCE || node.importKind === "type") return;

        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
          const { imported } = specifier;
          const name = imported.type === "Literal" ? imported.value : imported.name;

          if (name === IMPORTED) localNames.add(specifier.local.name);
        }
      },
      // A call can come before the import in source order, so the name check waits for the end
      // of the file.
      CallExpression(node) {
        const { callee } = node;

        if (callee.type === "Identifier") identifierCalls.push({ node, name: callee.name });
      },
      "Program:exit"() {
        for (const { node, name } of identifierCalls) {
          if (localNames.has(name) && runsAtModuleLoad(node)) {
            context.report({ node, messageId: "moduleScopeDb", data: { name } });
          }
        }
      },
    };
  },
});
