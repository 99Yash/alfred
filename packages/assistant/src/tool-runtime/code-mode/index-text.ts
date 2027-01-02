/**
 * The `system.code_run` description: how to write a safe script (ADR-0124 decision 7), and the
 * index of host functions (decision 3). Each index line has the tool's first sentence (or its full
 * description, `codeModeDescription`), its input
 * from the model-facing schema, and its output from the compiler (`guest-index.generated.ts`).
 */

import { collapseWhitespace, MODEL_RESULT_MAX_BYTES } from "@alfred/contracts";
import { CALL_DIRECTLY_FIX } from "@alfred/contracts/app-errors";
import { z } from "zod";
import type { RegisteredTool } from "../internal/registry";
import {
  GUEST_OUTPUT_TYPES,
  GUEST_REFUSAL_TYPE,
  GUEST_SHARED_TYPES,
} from "./guest-index.generated";
import { MCP_READ_PATH, RUN_NOW_PATH } from "./host-bindings";
import { HOST_READ_DELIVERY_MAX_BYTES } from "./result-budget";
import { RESULT_HANDLE_TTL_DAYS } from "../result-handle-store";
import { HOST_READS_IN_FLIGHT, READ_PROGRAM_LIMITS } from "./run-read-program";

type GuestPath = keyof typeof GUEST_OUTPUT_TYPES;

/**
 * The host paths that every index lists: the clock is not a read and needs no connection.
 * `mcp.read` is listed with the MCP discovery reads (`codeRunIndexPaths`).
 */
const ALWAYS_LISTED_PATHS: ReadonlySet<string> = new Set([RUN_NOW_PATH]);

/**
 * The paths that one run's index lists (ADR-0130 decision 6): `alfred.run.now`, the read tools that
 * the run can call, and `mcp.read` when the run can call the MCP discovery reads. Sorted, so the
 * same reads give the same description, and the prompt cache holds.
 */
export function codeRunIndexPaths(callableReads: readonly string[]): string[] {
  const paths = new Set([...callableReads, ...ALWAYS_LISTED_PATHS]);

  if (callableReads.some((name) => name.startsWith("mcp."))) paths.add(MCP_READ_PATH);

  return [...paths].toSorted();
}

/**
 * The description, built from the registered read tools. Throws when the read tools and the
 * generated index disagree, so a new `codeModeRead` tool cannot ship without its output type.
 * `listed` limits the index lines to one run's paths (`codeRunIndexPaths`). Without it, the index
 * lists every host function: the boot description, which a run with no pinned index keeps.
 */
export function codeRunDescription(
  readTools: readonly RegisteredTool[],
  listed?: ReadonlySet<string>,
): string {
  const indexed = new Set<string>(Object.keys(GUEST_OUTPUT_TYPES));
  const hostPaths = [MCP_READ_PATH, RUN_NOW_PATH];
  const declared = new Set<string>([...readTools.map((tool) => tool.name), ...hostPaths]);
  const missing = [...declared].filter((path) => !indexed.has(path));
  const extra = [...indexed].filter((path) => !declared.has(path));

  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `[code-mode] the index and the codeModeRead tools disagree (missing: ${missing.join(", ") || "none"}; ` +
        `extra: ${extra.join(", ") || "none"}). Add the tool to codegen/code-mode-guest-index.ts and ` +
        "run node scripts/generate-code-mode-index.mjs",
    );
  }

  const isListed = (path: string): boolean => listed === undefined || listed.has(path);

  const lines = readTools
    .filter((tool) => isListed(tool.name))
    .map((tool) =>
      indexLine(
        tool.name,
        tool.codeModeDescription === "full"
          ? collapseWhitespace(tool.description)
          : firstSentence(tool.description),
        inputParam(tool),
        outputType(tool.name),
      ),
    );

  if (isListed(MCP_READ_PATH)) {
    lines.push(
      indexLine(
        MCP_READ_PATH,
        "Call one read-only tool of a connected MCP server (Gmail, Calendar, GitHub, and others).",
        'ref: <a ref whose route is "script", from mcp.list_tools or system.search_tools>, args?: { [key: string]: JsonValue }',
        outputType(MCP_READ_PATH),
      ),
    );
  }

  lines.push(
    indexLine(RUN_NOW_PATH, "The time now, in the user's timezone.", "", outputType(RUN_NOW_PATH)),
  );

  return [
    `Run JavaScript or TypeScript. Each async read below returns up to ${HOST_READ_DELIVERY_MAX_BYTES / 1024} KiB to the script.`,
    "- Use top-level await and return. Return plain JSON under " +
      `${READ_PROGRAM_LIMITS.maxResultBytes / 1024} KiB. You see up to ${MODEL_RESULT_MAX_BYTES / 1024} KiB. ` +
      "Long lists keep whole items from the start. `truncation` gives kept and total counts.",
    ...(isListed("alfred.run.result")
      ? [
          `- Script results last ${RESULT_HANDLE_TTL_DAYS} days. Read the full value with \`alfred.run.result({ handle })\`. ` +
            "Earlier turns list each handle, input, item count and fetch time. Fetch again only if stale.",
        ]
      : []),
    "- Filter on known fields. Return prose you need to judge.",
    '- Check `"refused" in result`. Return refusals alongside successes. ' +
      `For \`fix: "${CALL_DIRECTLY_FIX}"\`, call directly if available. Catch unexpected host errors.`,
    `- Await all reads. Use Promise.all for independent calls. The host queues calls above ${HOST_READS_IN_FLIGHT} in flight.`,
    `- Limits: ${READ_PROGRAM_LIMITS.timeoutMs / 1000} s, ${READ_PROGRAM_LIMITS.maxBridgeRequests} reads. No network, imports or timers. ` +
      "Date.now() and Math.random() are fixed. Date uses server time. Use alfred.run.now() for user time.",
    ...(isListed(MCP_READ_PATH)
      ? [
          "- MCP tools: find one with `mcp.list_tools({ query })`, read its schemas with " +
            '`mcp.inspect_tool({ ref })`, and call a hit whose `route` is `"script"` with ' +
            '`mcp.read(ref, args)`. A `"direct"` hit runs only as a direct mcp.call. `mcp.read` returns ' +
            '`{ status: "completed", result }` on success. If the tool has no output schema, first ' +
            "return a short sample of `result`, then write the real script.",
        ]
      : []),
    "",
    "type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };",
    "",
    // Compiler-printed from `GuestRefusal` (`codegen/code-mode-guest-index.ts`), so the
    // declaration cannot drift from what `guestRefusal` returns (ADR-0124 decision 3).
    `type Refusal = ${GUEST_REFUSAL_TYPE};`,
    ...sharedTypes([...declared].filter(isListed)),
    "",
    ...lines,
  ].join("\n");
}

function indexLine(path: string, summary: string, params: string, output: string): string {
  return `// ${summary}\n${path}(${params}): Promise<${output} | Refusal>`;
}

function outputType(path: string): string {
  // SAFETY: `codeRunDescription` checked that every path it renders is a key of the index.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- key checked against the index above
  return GUEST_OUTPUT_TYPES[path as GuestPath];
}

/** The declarations of the shared types that the listed functions return. */
function sharedTypes(listed: readonly string[]): string[] {
  const outputs = listed.map(outputType);

  return Object.entries(GUEST_SHARED_TYPES)
    .filter(([name]) => outputs.some((output) => new RegExp(`\\b${name}\\b`).test(output)))
    .map(([name, type]) => `type ${name} = ${type};`);
}

/** The first sentence, at most 200 characters, so a long tool description stays one line. */
function firstSentence(description: string): string {
  const sentence = /^.*?[.!?](?=\s|$)/s.exec(description)?.[0] ?? description;
  const oneLine = collapseWhitespace(sentence);

  return oneLine.length > 200 ? `${oneLine.slice(0, 199)}…` : oneLine;
}

/** The tool's model-facing input as one parameter, from the JSON Schema the model sees. */
function inputParam(tool: RegisteredTool): string {
  const schema = z.toJSONSchema(tool.modelInputSchema, {
    io: "input",
    reused: "inline",
    unrepresentable: "any",
  });

  // An input with no required field may be left out.
  const optional = (schema.required ?? []).length === 0 ? "?" : "";

  return `input${optional}: ${renderSchema(schema)}`;
}

type JsonSchema = z.core.JSONSchema.BaseSchema;

/** A compact TypeScript rendering of the JSON Schema subset that zod emits for tool inputs. */
function renderSchema(schema: JsonSchema | boolean | undefined): string {
  if (schema === undefined || schema === true) return "JsonValue";

  if (schema === false) return "never";

  if (schema.const !== undefined) return JSON.stringify(schema.const);

  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");

  const union = schema.anyOf ?? schema.oneOf;

  if (union) return union.map((member) => renderSchema(member)).join(" | ");

  if (schema.allOf) return schema.allOf.map((member) => renderSchema(member)).join(" & ");

  if (Array.isArray(schema.type)) {
    return schema.type.map((type) => renderSchema({ ...schema, type })).join(" | ");
  }

  switch (schema.type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return `${wrapUnion(renderSchema(Array.isArray(schema.items) ? undefined : schema.items))}[]`;
    case "object":
      return renderObject(schema);
    case undefined:
    default:
      return "JsonValue";
  }
}

function renderObject(schema: JsonSchema): string {
  const required = new Set(schema.required ?? []);

  const fields = Object.entries(schema.properties ?? {}).map(([key, property]) => {
    const optional = !required.has(key) || (isSchema(property) && property.default !== undefined);

    return `${key}${optional ? "?" : ""}: ${renderSchema(property)}`;
  });

  const extra = schema.additionalProperties;

  if (extra !== undefined && extra !== false) {
    fields.push(`[key: string]: ${renderSchema(extra)}`);
  }

  return fields.length === 0 ? "{}" : `{ ${fields.join("; ")} }`;
}

function isSchema(value: JsonSchema | boolean): value is JsonSchema {
  return value !== true && value !== false;
}

function wrapUnion(type: string): string {
  return type.includes(" | ") || type.includes(" & ") ? `(${type})` : type;
}
