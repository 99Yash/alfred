/**
 * Codegen input for the Code Mode index (ADR-0124 decision 3). Never imported, never run.
 *
 * `scripts/generate-code-mode-index.mjs` compiles this file with declaration emit. The compiler
 * prints each `guest<T>()` call as the expanded JSON form of `T`, which is the value a script gets
 * from that host function, because dispatch sanitizes every result to JSON. The script copies the
 * printed types into `src/tool-runtime/code-mode/guest-index.generated.ts`, and `pnpm check` fails
 * when that file is stale.
 *
 * Each type here is the one the tool's `execute` is annotated with, so a change to a tool's
 * result changes the index.
 */

import type {
  ActivityList,
  BriefingOutput,
  GetNoteResult,
  JsonValue,
  NotePage,
  GetThingResult,
  ThingKindLine,
  ThingList,
  ThingMatches,
  ThingOutput,
  PassthroughResult,
} from "@alfred/contracts";
import type { z } from "zod";
import type { GuestRefusal } from "../src/tool-runtime/code-mode/run-read-program";
import type {
  ListInstructionsResult,
  ListTodosResult,
  ReadUserContextResult,
  WebSearchToolResult,
} from "../src/tool-runtime/index";
import type {
  ContactsGetResult,
  ContactsListResult,
  ContactsSearchResult,
} from "../src/tool-runtime/internal/tools/contacts";
import type {
  CalendarRefresh,
  ForecastRefresh,
  WarningsRefresh,
} from "../src/tool-runtime/internal/tools/briefing-refresh";
import type { FetchUrlResult } from "../src/tool-runtime/internal/tools/fetch-url";
import type { McpInspectToolResult, McpListToolsResult } from "../src/connections/mcp/list-tools";
import type { LoadResultOutput } from "../src/tool-runtime/internal/tools/load-result";
import type { RecordFindResult, RecordGetResult } from "../src/tool-runtime/internal/tools/record";
import type { McpBrokerToolResult } from "../src/tool-runtime/internal/tools/mcp";
import type {
  currentTimeSnapshot,
  ReadScratchResult,
} from "../src/tool-runtime/internal/tools/system";
import type {
  VercelListDeploymentsResult,
  VercelListProjectsResult,
} from "../src/tool-runtime/internal/tools/vercel";

/**
 * The JSON form of `T`. The printer reuses an alias name for any type that has the same structure
 * as a declared one, so three markers make each level new, and the generator removes them: a `§`
 * before each string literal, a `"§"?: never` key in each object, and `"§JsonValue"` for the
 * recursive `JsonValue`, which the printer would elide.
 */
type Guest<T> = [SharedName<T>] extends [never] ? GuestShape<T> : `§$${SharedName<T>}`;

/**
 * The types that more than one read returns. The index declares each one once and names it in the
 * lines, so a prompt does not carry the same fields again. The marker of a name is `§$`.
 */
interface SharedTypes {
  NotePage: NotePage;
  Thing: ThingOutput;
}

type SharedName<T> = {
  [K in keyof SharedTypes]: [T, SharedTypes[K]] extends [SharedTypes[K], T] ? K : never;
}[keyof SharedTypes];

type GuestShape<T> = unknown extends T
  ? unknown
  : [JsonValue] extends [T]
    ? "§JsonValue"
    : [z.core.util.JSONType] extends [T]
      ? "§JsonValue"
      : T extends Date
        ? string
        : T extends string
          ? string extends T
            ? string
            : // A branded string has keys that `string` lacks; the model sees a plain string.
              [Exclude<keyof T, keyof string>] extends [never]
              ? `§${T}`
              : string
          : T extends number | boolean | null
            ? T
            : T extends undefined | bigint | symbol | ((...args: never[]) => void)
              ? never
              : T extends readonly (infer U)[]
                ? Guest<U>[]
                : T extends object
                  ? {
                      -readonly [K in keyof T as T[K] extends (...args: never[]) => void
                        ? never
                        : K]: Guest<T[K]>;
                    } & { "§"?: never } extends infer O
                    ? { [K in keyof O]: O[K] }
                    : never
                  : never;

declare function guest<T>(): Guest<T>;

declare function shape<T>(): GuestShape<T>;

/**
 * One entry per host path: a `codeModeRead` tool name, `mcp.read`, or `alfred.run.now`.
 * `codeRunDescription` checks the keys against the registered read tools at boot.
 */
export const GUEST_OUTPUTS = {
  "integrations.contacts.search": guest<ContactsSearchResult>(),
  "integrations.contacts.list": guest<ContactsListResult>(),
  "integrations.contacts.get": guest<ContactsGetResult>(),
  "integrations.vercel.listProjects": guest<VercelListProjectsResult>(),
  "integrations.vercel.listDeployments": guest<VercelListDeploymentsResult>(),
  "integrations.vercel.request": guest<PassthroughResult>(),
  "integrations.web.search": guest<WebSearchToolResult>(),
  "integrations.web.fetch": guest<FetchUrlResult>(),
  "integrations.calendar.refresh": guest<CalendarRefresh>(),
  "integrations.weather.forecast": guest<ForecastRefresh>(),
  "integrations.weather.warnings": guest<WarningsRefresh>(),
  "alfred.notes.find": guest<NotePage>(),
  "alfred.notes.get": guest<GetNoteResult>(),
  "alfred.notes.list": guest<NotePage>(),
  "alfred.things.match": guest<ThingMatches>(),
  "alfred.things.kinds": guest<ThingKindLine[]>(),
  "alfred.things.list": guest<ThingList>(),
  "alfred.things.get": guest<GetThingResult>(),
  "alfred.outputs.list": guest<BriefingOutput[]>(),
  "alfred.activity.list": guest<ActivityList>(),
  "alfred.record.find": guest<RecordFindResult>(),
  "alfred.record.get": guest<RecordGetResult>(),
  "system.read_user_context": guest<ReadUserContextResult>(),
  "alfred.instructions.list": guest<ListInstructionsResult>(),
  "alfred.todos.list": guest<ListTodosResult>(),
  "alfred.run.scratch.read": guest<ReadScratchResult>(),
  "alfred.run.result": guest<LoadResultOutput>(),
  "mcp.list_tools": guest<McpListToolsResult>(),
  "mcp.inspect_tool": guest<McpInspectToolResult>(),
  "mcp.read": guest<McpBrokerToolResult>(),
  "alfred.run.now": guest<ReturnType<typeof currentTimeSnapshot>>(),
};

/** The body of each shared type. */
export const GUEST_SHARED = {
  NotePage: shape<NotePage>(),
  Thing: shape<ThingOutput>(),
} satisfies { [K in keyof SharedTypes]: GuestShape<SharedTypes[K]> };

/**
 * The refusal that any read can return instead of its value (run-surface.md §4 rule 4). The
 * generator prints it once, and `codeRunDescription` gives it to the guest as `type Refusal`, so
 * the declaration is the compiler's print of the type that `guestRefusal` is annotated with.
 */
export const GUEST_REFUSAL = guest<GuestRefusal>();
