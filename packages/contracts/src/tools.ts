import { z } from "zod";
import type { BriefingSlot } from "./briefing";
import { enumGuard, isIndexable, isRecord, keyGuard } from "./guards";
import { typedKeys } from "./records";
import {
  INTEGRATION_DISPLAY_NAMES,
  INTEGRATION_SLUGS,
  INTEGRATION_TOOLS,
  isIntegrationSlug,
  type IntegrationSlug,
  type ToolReadClass,
} from "./integrations";

export const POLICY_MODES = ["autonomy", "gated"] as const;

export type PolicyMode = (typeof POLICY_MODES)[number];

/** The tool names that integration `I` declares. Each name is a path on the run surface. */
export type ToolNameOf<I extends IntegrationSlug> = (typeof INTEGRATION_TOOLS)[I][number];

/**
 * The name of a tool, which is its path on the run surface (`docs/theory/run-surface.md` decision
 * 16). The registry, dispatch, the provider, and Code Mode use this one name.
 */
export type ToolName = ToolNameOf<IntegrationSlug>;

/**
 * Run facts that change which tools are allowed. Only a live chat can use
 * conversation-bound tools, even if a background run reports into a chat.
 * Build it from validated run state only.
 */
export interface ToolRunContext {
  caller: "boss" | "sub_agent";
  interaction: "live_chat" | "background";
  /**
   * How this run reads (ADR-0124). Absent: each read tool is a direct tool. `code_run`: a chat run
   * with the flag on, so a read runs only inside `system.code_run`. `code_run_host`: one read of a
   * `system.code_run` script, set only by its nested dispatch.
   */
  readPath?: ToolReadPath;
  /** The briefing's frozen inputs. Both direct reads and script reads inherit them. */
  briefing?: {
    readonly date: string;
    readonly slot: BriefingSlot;
    readonly activityWindow: { readonly start: Date; readonly end: Date };
  };
  /**
   * The outward `system` tools that this run holds (ADR-0136 decision 2). Set for the sub-agent of
   * a workflow run, which has no revision of its own: without it, the child can write a todo that
   * the parent's revision does not list. Absent: no limit from here. A chat turn and its
   * sub-agents have none, and a workflow run itself is held by its revision's `allowedTools`.
   */
  outwardTools?: readonly ToolName[] | undefined;
}

export type ToolReadPath = "code_run" | "code_run_host";

/**
 * Stops new effects after a cancel (#559b). `cancelRunInTx` bumps `generation`.
 * The dispatch gate re-reads it before each effect; a higher value means the run
 * was cancelled mid-step.
 */
export const cancellationFenceSchema = z.object({
  generation: z.number().int().min(0),
});

export type CancellationFence = z.infer<typeof cancellationFenceSchema>;

/** The run was cancelled mid-step. The call did not run; never repeat it. */
export const cancellationEnvelopeSchema = z.object({
  status: z.literal("cancelled"),
  retry: z.literal("never"),
  message: z.string(),
});

export type CancellationEnvelope = z.infer<typeof cancellationEnvelopeSchema>;

/** Many surfaces compare against these names. `satisfies` makes a rename fail here. */
export const SPAWN_SUB_AGENT_TOOL = "alfred.run.agents.spawn" satisfies ToolName;

/** The one read tool of a `code_run` run (ADR-0124). */
export const CODE_RUN_TOOL = "system.code_run" satisfies ToolName;

/**
 * Parks a chat turn on a `question` approval (ADR-0099). Readers without the
 * registry key on this name. The registry checks at boot that it owns the arm.
 */
export const ASK_USER_TOOL = "alfred.run.ask" satisfies ToolName;

/** True when a staged row holds a question, not a write. Takes `string`: callers read stored names. */
export function isQuestionApproval(toolName: string): boolean {
  return currentToolName(toolName) === ASK_USER_TOOL;
}

export const TOOL_RISK_TIERS = ["no_risk", "low", "medium", "high"] as const;

export type ToolRiskTier = (typeof TOOL_RISK_TIERS)[number];

/**
 * Check a stored tier before you trust it. Only `"high"` gates (ADR-0069), so a bad
 * value would un-gate. On false, fall back to the conservative floor.
 */
export const isToolRiskTier = enumGuard(TOOL_RISK_TIERS);

/** Tiers that can change state outside Alfred. `low` is a read, so it is absent. */
export const WRITE_RISK_TIERS = ["medium", "high"] as const satisfies readonly ToolRiskTier[];

export const isWriteRiskTier = enumGuard(WRITE_RISK_TIERS);

export type RiskTierCounts = Record<ToolRiskTier, number>;

/**
 * The declared output of a confirmed read (ADR-0124 amendment 2026-11-18). Only a `structured`
 * read can enter a script. `binary` is file content, for example base64 bytes, so it runs direct.
 */
export const TOOL_OUTPUT_KINDS = ["structured", "binary"] as const;

export type ToolOutputKind = (typeof TOOL_OUTPUT_KINDS)[number];

/** Why a call stays direct, also carried by a public route-change error (ADR-0124). */
export const directReadRouteReasonSchema = z.enum([
  "not_a_confirmed_read",
  "binary_output",
  "undeclared_output",
  "needs_approval",
]);

export type DirectRouteReason = z.infer<typeof directReadRouteReasonSchema>;

/** Trusted wording shared by route refusals and the public failure catalog. */
export const DIRECT_READ_ROUTE_REASON_TEXT = {
  not_a_confirmed_read:
    "Alfred cannot confirm that it only reads: no built-in read-only endpoint and no exact read policy covers it.",
  binary_output: "It returns binary file content, which a script cannot use.",
  undeclared_output: "No trusted declaration says that its output is structured.",
  needs_approval:
    "It waits for the user's approval now, and only a direct call shows the approval card.",
} satisfies Record<DirectRouteReason, string>;

/**
 * What a discovery hit quotes about one tool (ADR-0130 C1): where it runs now, if it shows an
 * approval card, and its read class. Discovery quotes it, and dispatch decides again for each call.
 * - `script`: a `system.code_run` script can call it, and `approval` is `none`.
 * - `direct`: a direct tool call. `directReason` says why. Only a run that reads through scripts
 *   (`code_run`, or a script's nested `code_run_host` read) has one.
 * - `unavailable`: this run cannot call the tool. The route decision sends the call direct, and
 *   the run has no direct surface to make it on. Discovery says so, so the model does not learn a
 *   route that dispatch refuses. A run that reads through scripts can still not call a direct
 *   tool: its surface is `system.code_run` only.
 * - `class`: the class of a confirmed read (ADR-0130 decision 1). Absent for a tool that is not a
 *   confirmed read, and for a confirmed read that no code classifies.
 * One flat shape, not a union, so the script index that renders it stays short.
 */
export interface ToolRouteQuote {
  route: "script" | "direct" | "unavailable";
  directReason?: DirectRouteReason;
  approval: "none" | "card";
  class?: ToolReadClass;
}

/**
 * One remote tool on one MCP server, at one exact descriptor (ADR-0130 amendment (c)). A server
 * names a call's tool with it, and a rule on one server tool binds to it. The stored reason and
 * the policy write parse it.
 */
export const mcpServerToolRefSchema = z.object({
  connectionId: z.string().min(1),
  remoteName: z.string().min(1),
  descriptorHash: z.string().min(1),
});

/** `z.infer` gives a type alias, so a `Fix` that holds it stays assignable to `JsonValue`. */
export type McpServerToolRef = z.infer<typeof mcpServerToolRefSchema>;

/**
 * The rule on one server tool ("Always allow this action" on an MCP server, ADR-0130 amendment
 * (c)). It applies only while the tool keeps `descriptorHash`, so a changed tool asks again.
 */
export interface ServerToolRule {
  mode: PolicyMode;
  descriptorHash: string;
}

/**
 * `mode` is absent when a rule only holds exceptions; the user default then applies.
 * - `toolOverrides`: the rule on one tool of the integration, keyed by its path.
 * - `serverToolOverrides`: the rule on one server tool, keyed by connection id, then by remote
 *   tool name. A connection has one integration (a built-in's provider, else `mcp`).
 */
export interface IntegrationRule {
  mode?: PolicyMode;
  toolOverrides?: Partial<Record<ToolName, PolicyMode>>;
  serverToolOverrides?: Record<string, Record<string, ServerToolRule>>; // drift-ok: keyed by connection id and remote tool name, both open
}

export type IntegrationRules = Partial<Record<IntegrationSlug, IntegrationRule>>; // drift-ok: sparse per-user overrides; absence is the default mode

/** The per-integration mode for the policy editor. Ignores per-tool overrides (see `resolveToolModeDecision`). */
export function resolveIntegrationMode(
  rules: IntegrationRules,
  slug: IntegrationSlug,
  defaultMode: PolicyMode,
): PolicyMode {
  return rules[slug]?.mode ?? defaultMode;
}

/**
 * One tool's mode, and the setting that set it (ADR-0130 decision 4).
 * - `tool_override`: the tool's own "Always allow" override.
 * - `server_tool`: the rule on one server tool, at the call's descriptor.
 * - `integration`: the mode on the integration page.
 * - `default`: the global default, because the integration has no mode of its own.
 */
export interface ToolModeDecision {
  mode: PolicyMode;
  source: ApprovalModeSource;
}

/** The setting that supplied a tool's mode (`ToolModeDecision`). */
export type ApprovalModeSource = "tool_override" | "server_tool" | "integration" | "default";

/**
 * The rule on one server tool that applies to `serverTool` now: a rule at the same descriptor
 * hash. A rule at another hash applies to nothing, so the tool asks again (ADR-0130 amendment (c)).
 */
export function serverToolRuleOf(
  rules: IntegrationRules,
  integration: IntegrationSlug,
  serverTool: McpServerToolRef,
): ServerToolRule | undefined {
  const rule = storedServerToolRuleOf(rules, integration, serverTool);

  return rule?.descriptorHash === serverTool.descriptorHash ? rule : undefined;
}

/** The stored rule on one server tool at any descriptor hash, so a page can show an old one. */
export function storedServerToolRuleOf(
  rules: IntegrationRules,
  integration: IntegrationSlug,
  serverTool: Pick<McpServerToolRef, "connectionId" | "remoteName">,
): ServerToolRule | undefined {
  return rules[integration]?.serverToolOverrides?.[serverTool.connectionId]?.[
    serverTool.remoteName
  ];
}

/**
 * The mode of a call on one server tool: its rule at this descriptor, then the integration's
 * mode, then the user default. The rule beats the integration mode, as a tool override does.
 */
export function resolveServerToolModeDecision(
  rules: IntegrationRules,
  integration: IntegrationSlug,
  serverTool: McpServerToolRef,
  defaultMode: PolicyMode,
): ToolModeDecision {
  const rule = serverToolRuleOf(rules, integration, serverTool);

  if (rule !== undefined) return { mode: rule.mode, source: "server_tool" };

  return resolveIntegrationModeDecision(rules, integration, defaultMode);
}

/** The mode of one integration, and whether its own rule or the global default supplied it. */
export function resolveIntegrationModeDecision(
  rules: IntegrationRules,
  slug: IntegrationSlug,
  defaultMode: PolicyMode,
): ToolModeDecision {
  const mode = rules[slug]?.mode;

  return mode === undefined
    ? { mode: defaultMode, source: "default" }
    : { mode, source: "integration" };
}

/**
 * One tool's mode: its override, then its integration's mode, then the user default. The server's
 * `resolvePolicyDecision` adds the `system.*` floor and the rule of a built-in `mcp.call`.
 */
export function resolveToolModeDecision(
  rules: IntegrationRules,
  toolName: ToolName,
  defaultMode: PolicyMode,
): ToolModeDecision {
  const integration = integrationFromToolName(toolName);
  const override = toolOverrideOf(rules[integration], toolName);

  if (override !== undefined) return { mode: override, source: "tool_override" };

  return resolveIntegrationModeDecision(rules, integration, defaultMode);
}

/** The override on one tool. */
export function toolOverrideOf(
  rule: IntegrationRule | undefined,
  toolName: ToolName,
): PolicyMode | undefined {
  return rule?.toolOverrides?.[toolName];
}

/**
 * The old names that key a tool override in these rules. A stored rule holds only paths, and
 * migration 0194 checks it at deploy (run-surface.md decision 16). The type cannot prove that for
 * a JSON column, so a reader that acts on the rules refuses them when this list is not empty: the
 * lookup by path would skip the override under the old name, and the call would get another mode.
 */
export function legacyToolOverrideKeys(rules: IntegrationRules): LegacyToolName[] {
  return Object.values(rules).flatMap((rule) =>
    Object.keys(rule.toolOverrides ?? {}).filter(isLegacyToolName),
  );
}

/** The mode of `resolveToolModeDecision`, for a caller that does not name the setting. */
export function resolveToolMode(
  rules: IntegrationRules,
  toolName: ToolName,
  defaultMode: PolicyMode,
): PolicyMode {
  return resolveToolModeDecision(rules, toolName, defaultMode).mode;
}

/**
 * Set or clear (`null`) one tool's override. An override equal to the integration's mode is
 * dropped, so `toolOverrides` holds only real exceptions. The client and server mutators share it.
 */
export function withToolOverride(
  rules: IntegrationRules,
  toolName: ToolName,
  mode: PolicyMode | null,
  defaultMode: PolicyMode,
): IntegrationRules {
  const integration = integrationFromToolName(toolName);
  const rule = rules[integration];
  const overrides = { ...rule?.toolOverrides };

  if (mode === null || mode === resolveIntegrationMode(rules, integration, defaultMode)) {
    delete overrides[toolName];
  } else {
    overrides[toolName] = mode;
  }

  return withIntegrationRule(rules, integration, { ...rule, toolOverrides: overrides });
}

/**
 * Set or clear (`null`) the rule on one server tool. The rule binds to `serverTool.descriptorHash`.
 * A connection keeps one rule for each remote tool, so a new rule replaces one at an old hash.
 * A rule equal to the integration's mode is dropped, as `withToolOverride` drops an override.
 * The client and server mutators share it.
 */
export function withServerToolOverride(
  rules: IntegrationRules,
  integration: IntegrationSlug,
  serverTool: McpServerToolRef,
  mode: PolicyMode | null,
  defaultMode: PolicyMode,
): IntegrationRules {
  const rule = rules[integration];
  const { connectionId, remoteName, descriptorHash } = serverTool;
  const connectionRules = { ...rule?.serverToolOverrides?.[connectionId] };

  if (mode === null || mode === resolveIntegrationMode(rules, integration, defaultMode)) {
    delete connectionRules[remoteName];
  } else {
    connectionRules[remoteName] = { mode, descriptorHash };
  }

  const { [connectionId]: _previous, ...otherConnections } = rule?.serverToolOverrides ?? {};

  const serverToolOverrides =
    Object.keys(connectionRules).length > 0
      ? { ...otherConnections, [connectionId]: connectionRules }
      : otherConnections;

  return withIntegrationRule(rules, integration, { ...rule, serverToolOverrides });
}

/** Put `rule` on `integration` with its empty parts removed, or drop the integration's rule when it is empty. */
function withIntegrationRule(
  rules: IntegrationRules,
  integration: IntegrationSlug,
  rule: IntegrationRule,
): IntegrationRules {
  const toolOverrides = rule.toolOverrides ?? {};
  const serverToolOverrides = rule.serverToolOverrides ?? {};

  const next: IntegrationRule = {
    ...(rule.mode ? { mode: rule.mode } : {}),
    ...(Object.keys(toolOverrides).length > 0 ? { toolOverrides } : {}),
    ...(Object.keys(serverToolOverrides).length > 0 ? { serverToolOverrides } : {}),
  };

  const { [integration]: _previous, ...rest } = rules;

  return Object.keys(next).length > 0 ? { ...rest, [integration]: next } : rest;
}

/** The integration that declares each tool. Built once from the registry. */
const INTEGRATION_OF_TOOL: ReadonlyMap<string, IntegrationSlug> = new Map(
  INTEGRATION_SLUGS.flatMap((integration) =>
    INTEGRATION_TOOLS[integration].map((name): [string, IntegrationSlug] => [name, integration]),
  ),
);

export function integrationFromToolName(toolName: ToolName): IntegrationSlug {
  const integration = INTEGRATION_OF_TOOL.get(toolName);

  if (integration) return integration;
  throw new Error(`Unknown integration in tool name '${toolName}'`);
}

export function isToolName(value: unknown): value is ToolName {
  return typeof value === "string" && INTEGRATION_OF_TOOL.has(value);
}

/**
 * The words of a tool name, verb first: `alfred.todos.list` gives `list todos`, and
 * `integrations.vercel.listDeployments` gives `list deployments`. The root, and the service slug
 * under `integrations`, are not words of the action. Discovery and the name repair of dispatch
 * read them.
 */
export function toolActionWords(name: ToolName): string[] {
  const [root, ...segments] = name.split(".");
  const path = root === "integrations" ? segments.slice(1) : segments;
  const verb = path.at(-1) ?? "";
  const nouns = path.slice(0, -1).toReversed();

  return [verb, ...nouns].flatMap(pathWords);
}

/** `listDeployments` and `list_deployments` both give `list`, `deployments`. */
export function pathWords(segment: string): string[] {
  return segment
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

/** For model-facing JSON Schema enums. */
export const TOOL_NAMES: readonly ToolName[] = INTEGRATION_SLUGS.flatMap(
  (integration) => INTEGRATION_TOOLS[integration],
);

/**
 * The old name of each renamed tool, mapped to its path (run-surface.md decision 16). A stored row
 * of history keeps its old name: a tool call, a script ledger, a chat message. A reader of such a
 * row maps the name here. A stored row that a run reads to act (an action policy, a workflow
 * revision, an approval that waits) holds only paths, so its parse is strict.
 */
export const LEGACY_TOOL_NAMES = {
  "system.current_time": "alfred.run.now",
  "system.author_workflow": "alfred.workflows.draft",
  "system.recover_workflow": "alfred.workflows.recheck",
  "system.activate_workflow": "alfred.workflows.activate",
  "system.spawn_sub_agent": "alfred.run.agents.spawn",
  "system.read_scratch": "alfred.run.scratch.read",
  "system.load_result": "alfred.run.result",
  "system.write_scratch": "alfred.run.scratch.write",
  "system.promote": "alfred.run.scratch.promote",
  "system.remember": "alfred.instructions.save",
  "system.list_instructions": "alfred.instructions.list",
  "system.forget_instruction": "alfred.instructions.retire",
  "system.edit_instruction": "alfred.instructions.edit",
  "system.list_todos": "alfred.todos.list",
  "system.resolve_todo": "alfred.todos.dismiss",
  "system.suggest_todo": "alfred.todos.suggest",
  "system.web_search": "integrations.web.search",
  "system.fetch_url": "integrations.web.fetch",
  "system.create_artifact": "alfred.artifacts.create",
  "system.update_artifact": "alfred.artifacts.update",
  "system.ask_user": "alfred.run.ask",
  "sheets.append_values": "integrations.sheets.appendValues",
  "contacts.search": "integrations.contacts.search",
  "contacts.list": "integrations.contacts.list",
  "contacts.get": "integrations.contacts.get",
  "vercel.list_projects": "integrations.vercel.listProjects",
  "vercel.list_deployments": "integrations.vercel.listDeployments",
  "vercel.redeploy": "integrations.vercel.redeploy",
  "vercel.request": "integrations.vercel.request",
} as const satisfies Record<string, ToolName>;

export type LegacyToolName = keyof typeof LEGACY_TOOL_NAMES;

/**
 * The old name of each merged tool (run-surface.md decision 26). A merge changes the input, so an
 * old name is not in {@link LEGACY_TOOL_NAMES}, and {@link currentToolName} does not map it: a
 * reader that maps a name and then parses the input or the result would misread the row.
 *
 * - Input at a boundary (a call that a checkpoint saved, or a call of the model) maps the name and
 *   the input with `mergedToolCall` (`merged-tools.ts`).
 * - A reader of history keeps the old name. Its label and category are here.
 * - A retry key of a merged write uses the old name and the old input (`hashToolInput`,
 *   `merged-tools.ts`).
 */
export const MERGED_TOOL_NAMES = {
  "system.search_context": {
    into: ["alfred.record.find"],
    label: {
      running: "Gathering context",
      done: "Gathered context",
      title: "search across your context",
    },
    category: "source",
  },
  "system.corpus_search": {
    into: ["alfred.record.find"],
    label: {
      running: "Searching your documents",
      done: "Searched your documents",
      title: "search your ingested documents",
    },
    category: "source",
  },
  "system.read_chat_history": {
    into: ["alfred.record.find", "alfred.record.get"],
    label: {
      running: "Searching conversation history",
      done: "Searched conversation history",
      title: "search conversation history",
    },
    category: "source",
  },
  "system.append_artifact_page": {
    into: ["alfred.artifacts.append"],
    label: { running: "Adding a page", done: "Added a page", title: "add an artifact page" },
    category: "action",
  },
  "system.append_artifact_section": {
    into: ["alfred.artifacts.append"],
    label: {
      running: "Writing a section",
      done: "Wrote a section",
      title: "write a document section",
    },
    category: "action",
  },
} as const satisfies Record<
  string,
  { into: readonly ToolName[]; label: ToolLabel; category: ToolCategory }
>;

export type MergedToolName = keyof typeof MERGED_TOOL_NAMES;

export const isMergedToolName = keyGuard(MERGED_TOOL_NAMES);

/**
 * The old names of the merged tools that became this tool. A reader of history that must find the
 * rows of a tool, for example its stored results, uses them beside {@link storedNamesOfTool}.
 */
export function mergedNamesOfTool(toolName: ToolName): readonly MergedToolName[] {
  return typedKeys(MERGED_TOOL_NAMES).filter((name) =>
    MERGED_TOOL_NAMES[name].into.some((path: ToolName) => path === toolName),
  );
}

/**
 * A tool name in a stored row: a path, or an old name from before the rename (decision 16). A
 * column of history has this type, so a reader must map the name ({@link currentToolName}) before
 * it compares the name with a path.
 */
export type StoredToolName = ToolName | LegacyToolName;

/** The old names of each renamed tool: the reverse of {@link LEGACY_TOOL_NAMES}. */
const LEGACY_NAMES_OF_TOOL: ReadonlyMap<ToolName, readonly LegacyToolName[]> = Map.groupBy(
  typedKeys(LEGACY_TOOL_NAMES),
  (legacy) => LEGACY_TOOL_NAMES[legacy],
);

/**
 * Every name a stored row can hold for this tool: its path and its old names. A query of history
 * rows by tool name uses it.
 */
export function storedNamesOfTool(toolName: ToolName): readonly (ToolName | LegacyToolName)[] {
  return [toolName, ...(LEGACY_NAMES_OF_TOOL.get(toolName) ?? [])];
}

const isLegacyToolName = keyGuard(LEGACY_TOOL_NAMES);

/**
 * The current name of a stored name: the name itself, or the path of an old name. `null` for a
 * name that no tool has now, for example a retired name.
 */
export function currentToolName(value: string): ToolName | null {
  if (isToolName(value)) return value;

  return isLegacyToolName(value) ? LEGACY_TOOL_NAMES[value] : null;
}

/**
 * Whether a stored name names this tool: the tool's path, one of its old names, or the old name
 * of a merged tool that became it (run-surface.md decisions 16 and 26). A check that a saved row
 * belongs to a call uses it.
 */
export function storedNameIsTool(stored: string, toolName: ToolName): boolean {
  if (isMergedToolName(stored)) return mergedNamesOfTool(toolName).includes(stored);

  return currentToolName(stored) === toolName;
}

/** The current name of a name from a stored row. Each old name has a path, so the map is total. */
export function toolNameOfStored(name: StoredToolName): ToolName {
  return isLegacyToolName(name) ? LEGACY_TOOL_NAMES[name] : name;
}

/** `z.custom`, not `.refine`: only `z.custom` keeps the narrowed type in `z.infer`. */
export const toolNameSchema = z.custom<ToolName>((value) => isToolName(value), "Invalid tool name");

/**
 * A tool name in a row of history: a current name, or an old name that maps to its path
 * (decision 16). The old name of a merged tool maps to its first path (decision 26), with no look
 * at the input. So the path is not always the path that the call became: a `fetch` of
 * `system.read_chat_history` became `alfred.record.get`, but it maps to `alfred.record.find`. Use
 * this schema only where a name without its input is enough (a loaded tool, a card's reason, a
 * policy push). A row that a run reads to act, and new input, stay strict ({@link toolNameSchema}).
 */
export const storedToolNameSchema = z.string().transform((value, ctx): ToolName => {
  if (isMergedToolName(value)) return MERGED_TOOL_NAMES[value].into[0];
  const name = currentToolName(value);

  if (name !== null) return name;
  ctx.addIssue({ code: "custom", message: "Invalid tool name" });

  return z.NEVER;
});

/**
 * Names of removed tools that a saved row can still hold, for example a workflow revision that
 * lists `system.await_sub_agent` (ADR-0130 amendment (i)). Only a parse of a saved row accepts
 * them. New input stays strict.
 */
const RETIRED_TOOL_NAMES = ["system.await_sub_agent"] as const;

const retiredToolNameSchema = z.enum(RETIRED_TOOL_NAMES);

export type RetiredToolName = z.infer<typeof retiredToolNameSchema>;

export function isRetiredToolName(value: unknown): value is RetiredToolName {
  return retiredToolNameSchema.safeParse(value).success;
}

/** Marks a dropped entry inside a saved-list parse. It never leaves the parse. */
const RETIRED_ENTRY: symbol = Symbol("retired tool entry");

function retiredEntry(): symbol {
  return RETIRED_ENTRY;
}

function isKeptEntry<T>(entry: T): entry is Exclude<T, symbol> {
  return entry !== RETIRED_ENTRY;
}

function toolNameList(max: number, name: z.ZodType<ToolName>) {
  return z
    .array(z.union([retiredToolNameSchema.transform(retiredEntry), name]))
    .max(max)
    .transform((names) => names.filter(isKeptEntry));
}

/**
 * A saved list of tool names in a row that a run reads to act, for example the allowed tools of a
 * workflow revision. Each entry must be a path or a retired name, and the list keeps the max of
 * its saved schema, so an object, an old name, or a list over the max still fails. Then each
 * retired name drops.
 */
export function savedToolNameList(max: number) {
  return toolNameList(max, toolNameSchema);
}

/**
 * A saved list of tool names in a row of history, for example the persisted effects of a call. It
 * is {@link savedToolNameList}, but an old name maps to its path (decision 16). A replay reads such
 * a row, and the old server wrote it, so one old name must not fail the list.
 */
export function historyToolNameList(max: number) {
  return toolNameList(max, storedToolNameSchema);
}

/**
 * A saved list of entries that name a tool in `tool`, for example the capabilities of a workflow.
 * Each entry must be an object with a retired name in `tool`, or match `entry`. An entry with an
 * old name in `tool`, or the old name of a merged tool, fails, also when `entry` takes any string there (a requested capability), so
 * the list never passes an old name on unchanged. The list keeps the max of its saved schema. Then
 * each entry with a retired name drops.
 */
export function savedToolEntryList<Entry extends z.ZodType<{ tool: string }>>(
  entry: Entry,
  max: number,
) {
  return z
    .array(
      z
        .unknown()
        .refine(
          (value) =>
            !(isRecord(value) && (isLegacyToolName(value.tool) || isMergedToolName(value.tool))),
          "Old tool name: a row that a run reads to act holds only paths",
        )
        .pipe(
          z.union([z.looseObject({ tool: retiredToolNameSchema }).transform(retiredEntry), entry]),
        ),
    )
    .max(max)
    .transform((entries) => entries.filter(isKeptEntry));
}

/**
 * The name that a hash of a tool call holds: the first name of the tool. A rename must not change
 * a retry key, or a retry after the deploy misses the row that the old server wrote: a rejected
 * write runs again, and a saved read runs again (AWS, "Making retries safe with idempotent APIs").
 * So a renamed tool hashes under its old name, and the old server and the new server agree. A
 * merged write also changes its input, so `hashToolInput` (`merged-tools.ts`) owns that case.
 */
export function hashNameOfTool(toolName: ToolName): string {
  return LEGACY_NAMES_OF_TOOL.get(toolName)?.[0] ?? toolName;
}

/**
 * The parameter type when an `IntegrationSlug` reaches {@link humanizeSlug}. No value has
 * this type, so the call fails to compile. Read the name off the registry instead:
 * `INTEGRATION_DISPLAY_NAMES[slug]`, or {@link integrationDisplayName} for an unchecked string.
 */
interface IntegrationSlugUseIntegrationDisplayName {
  readonly "Use INTEGRATION_DISPLAY_NAMES[slug] or integrationDisplayName, not humanizeSlug": never;
}

/**
 * The parameter type when an open string type reaches {@link humanizeSlug}: plain `string`,
 * a union that holds `string`, or a template pattern such as `` `${string}_received` ``. No
 * value has this type, so the call fails to compile. An open string can hold `system`, and no
 * single answer is right for it: "System" for a field or code, "Alfred" for the integration.
 */
interface OpenStringNarrowToItsOwningUnionOrCallIntegrationDisplayName {
  readonly "Narrow the value to the literal union of its owning schema or tuple, or call integrationDisplayName if it can be a provider": never;
}

/**
 * `true` for each member of `S` that has no finite set of values. `Record<"a", 1>` requires
 * the key `a`, so `{}` is not assignable to it. `Record<string, 1>` and a template-pattern key
 * make an index signature, so `{}` is assignable.
 */
type OpenStringMember<S extends string> = S extends unknown
  ? {} extends Record<S, 1>
    ? true
    : false
  : never;

/**
 * The formatting of {@link humanizeSlug}, without its type gate. Module-private on purpose: the
 * open-string callers in this module ask the registry first ({@link integrationDisplayName}) or
 * format a position that cannot hold an integration ({@link humanizeToolName}).
 */
function titleCaseSlug(value: string): string {
  return value.replaceAll("_", " ").replace(/\b\w/g, (m) => m.toUpperCase());
}

/**
 * `append_values` to `Append Values`, for a member of a closed literal union (a `z.enum`, a `const`
 * tuple element, a `.$type<>()` column). Two argument types fail to compile:
 *
 * - A type that is or includes an `IntegrationSlug`. Use `INTEGRATION_DISPLAY_NAMES[slug]`.
 * - An open string type (`string`, `string | "a"`, `` `${string}_x` ``). Narrow it to the
 *   literal union of its owning schema, or call {@link integrationDisplayName} if the value
 *   can be a provider.
 *
 * So no value that reaches this function can be a registry slug, and it needs no registry
 * casing (`github` to "GitHub").
 */
export function humanizeSlug<S extends string>(
  value: S &
    (true extends OpenStringMember<S>
      ? OpenStringNarrowToItsOwningUnionOrCallIntegrationDisplayName
      : [Extract<S, IntegrationSlug>] extends [never]
        ? unknown
        : IntegrationSlugUseIntegrationDisplayName),
): string {
  return titleCaseSlug(value);
}

/**
 * The display name of a value that may be an integration slug. An unknown value is title-cased
 * like {@link humanizeSlug}. This is the only open-string entry to that formatting: a value that
 * can name a provider must ask the registry first.
 */
export function integrationDisplayName(value: string): string {
  return isIntegrationSlug(value) ? INTEGRATION_DISPLAY_NAMES[value] : titleCaseSlug(value);
}

export interface ToolLabel {
  /** Shown while the call runs. */
  running: string;
  done: string;
  /** Lowercase imperative, so it reads after "Alfred wants to ...". */
  title: string;
}

/** Keyed by `ToolName`, so a new tool fails to compile without a label. */
export const TOOL_LABELS = {
  "system.search_tools": {
    running: "Searching for a tool",
    done: "Searched for a tool",
    title: "search for a tool",
  },
  "system.load_tool": {
    running: "Loading a tool",
    done: "Loaded a tool",
    title: "load a tool",
  },
  "alfred.run.now": {
    running: "Checking the current time",
    done: "Checked the current time",
    title: "check the current time",
  },
  "alfred.workflows.draft": {
    running: "Saving a workflow draft",
    done: "Saved a workflow draft",
    title: "save a workflow draft",
  },
  "alfred.workflows.recheck": {
    running: "Recovering a workflow draft",
    done: "Recovered a workflow draft",
    title: "recover a workflow draft",
  },
  "alfred.workflows.activate": {
    running: "Activating a workflow",
    done: "Activated a workflow",
    title: "activate a workflow",
  },
  "alfred.run.agents.spawn": {
    running: "Delegating a sub-task",
    done: "Delegated a sub-task",
    title: "delegate a sub-task",
  },
  "system.read_user_context": {
    running: "Reading user context",
    done: "Read user context",
    title: "read user context",
  },
  "alfred.run.scratch.read": { running: "Reading notes", done: "Read notes", title: "read notes" },
  "alfred.run.result": {
    running: "Reading an earlier result",
    done: "Read an earlier result",
    title: "read an earlier result",
  },
  "system.code_run": {
    running: "Reading with a script",
    done: "Read with a script",
    title: "read with a script",
  },
  "alfred.run.scratch.write": { running: "Saving notes", done: "Saved notes", title: "save notes" },
  "alfred.run.scratch.promote": {
    running: "Recording a finding",
    done: "Recorded a finding",
    title: "record a finding",
  },
  "alfred.instructions.save": {
    running: "Remembering an instruction",
    done: "Remembered an instruction",
    title: "remember an instruction",
  },
  "alfred.instructions.list": {
    running: "Reviewing your standing instructions",
    done: "Reviewed your standing instructions",
    title: "review standing instructions",
  },
  "alfred.instructions.retire": {
    running: "Removing a standing instruction",
    done: "Removed a standing instruction",
    title: "remove a standing instruction",
  },
  "alfred.instructions.edit": {
    running: "Updating a standing instruction",
    done: "Updated a standing instruction",
    title: "update a standing instruction",
  },
  "alfred.todos.list": {
    running: "Reviewing your to-dos",
    done: "Reviewed your to-dos",
    title: "review to-dos",
  },
  "alfred.todos.dismiss": {
    running: "Resolving a to-do",
    done: "Resolved a to-do",
    title: "resolve a to-do",
  },
  "alfred.todos.suggest": {
    running: "Suggesting a to-do",
    done: "Suggested a to-do",
    title: "suggest a to-do",
  },
  "integrations.calendar.refresh": {
    running: "Checking your calendar",
    done: "Checked your calendar",
    title: "refresh the briefing calendar",
  },
  "integrations.weather.forecast": {
    running: "Checking the forecast",
    done: "Checked the forecast",
    title: "check the forecast",
  },
  "integrations.weather.warnings": {
    running: "Checking official warnings",
    done: "Checked official warnings",
    title: "check official warnings",
  },
  "integrations.web.search": {
    running: "Searching the web",
    done: "Searched the web",
    title: "search the web",
  },
  "integrations.web.fetch": {
    running: "Reading a web page",
    done: "Read a web page",
    title: "read a web page",
  },
  "alfred.notes.find": {
    running: "Searching what I know",
    done: "Searched what I know",
    title: "search Notes",
  },
  "alfred.notes.get": { running: "Reading a Note", done: "Read a Note", title: "read a Note" },
  "alfred.notes.list": {
    running: "Reviewing what I know",
    done: "Reviewed what I know",
    title: "review Notes",
  },
  "alfred.things.match": {
    running: "Finding what you mean",
    done: "Found what you mean",
    title: "find a thing by name",
  },
  "alfred.things.kinds": {
    running: "Checking what I track",
    done: "Checked what I track",
    title: "check what Alfred tracks",
  },
  "alfred.things.list": {
    running: "Reviewing what I track",
    done: "Reviewed what I track",
    title: "review what Alfred tracks",
  },
  "alfred.things.get": {
    running: "Looking it up",
    done: "Looked it up",
    title: "look up a thing",
  },
  "alfred.outputs.list": {
    running: "Reading past briefings",
    done: "Read past briefings",
    title: "read past briefings",
  },
  "alfred.activity.list": {
    running: "Reading recent activity",
    done: "Read recent activity",
    title: "read activity",
  },
  "alfred.record.find": {
    running: "Gathering context",
    done: "Gathered context",
    title: "search what came in",
  },
  "alfred.record.get": {
    running: "Reading a past item",
    done: "Read a past item",
    title: "read a message, tool call, or attachment",
  },
  "alfred.artifacts.create": {
    running: "Creating an artifact",
    done: "Created an artifact",
    title: "create an artifact",
  },
  "alfred.artifacts.append": {
    running: "Adding to an artifact",
    done: "Added to an artifact",
    title: "add a section or a page to an artifact",
  },
  "alfred.artifacts.update": {
    running: "Updating an artifact",
    done: "Updated an artifact",
    title: "update an artifact",
  },
  "alfred.run.ask": {
    running: "Waiting for your answer",
    // Also used for a dismissed or expired question, so it must not claim an answer.
    done: "Asked you a question",
    title: "ask you a question",
  },

  "mcp.call": {
    running: "Calling a connected tool",
    done: "Called a connected tool",
    title: "call a connected tool",
  },
  "mcp.list_tools": {
    running: "Listing connected tools",
    done: "Listed connected tools",
    title: "list connected tools",
  },
  "mcp.inspect_tool": {
    running: "Inspecting a connected tool",
    done: "Inspected a connected tool",
    title: "inspect a connected tool",
  },

  "integrations.sheets.appendValues": {
    running: "Appending spreadsheet rows",
    done: "Appended spreadsheet rows",
    title: "append spreadsheet rows",
  },

  "integrations.contacts.search": {
    running: "Searching contacts",
    done: "Searched contacts",
    title: "search contacts",
  },
  "integrations.contacts.list": {
    running: "Listing contacts",
    done: "Listed contacts",
    title: "list contacts",
  },
  "integrations.contacts.get": {
    running: "Reading a contact",
    done: "Read a contact",
    title: "read a contact",
  },

  "integrations.vercel.listProjects": {
    running: "Listing Vercel projects",
    done: "Listed Vercel projects",
    title: "list Vercel projects",
  },
  "integrations.vercel.listDeployments": {
    running: "Checking Vercel deployments",
    done: "Checked Vercel deployments",
    title: "check Vercel deployments",
  },
  "integrations.vercel.redeploy": {
    running: "Redeploying on Vercel",
    done: "Triggered a Vercel redeploy",
    title: "redeploy a Vercel deployment",
  },
  "integrations.vercel.request": {
    running: "Querying the Vercel API",
    done: "Queried the Vercel API",
    title: "run a read-only Vercel API request",
  },
} satisfies Record<ToolName, ToolLabel>;

/** `null` for an unregistered name. */
export function toolLabel(toolName: string): ToolLabel | null {
  if (isMergedToolName(toolName)) return MERGED_TOOL_NAMES[toolName].label;
  const name = currentToolName(toolName);

  return name === null ? null : TOOL_LABELS[name];
}

/**
 * For run summaries, and the "writes" fact: an `action` call writes ({@link isActionTool}).
 * `system` is plumbing and never leads the summary.
 */
export type ToolCategory = "source" | "action" | "system";

export const TOOL_CATEGORIES = {
  "system.search_tools": "system",
  "system.load_tool": "system",
  "alfred.run.now": "system",
  "alfred.workflows.draft": "action",
  "alfred.workflows.recheck": "action",
  "alfred.workflows.activate": "action",
  "alfred.run.agents.spawn": "system",
  "system.read_user_context": "system",
  "alfred.run.scratch.read": "system",
  "alfred.run.result": "system",
  "alfred.run.scratch.write": "system",
  "alfred.run.scratch.promote": "action",
  "alfred.instructions.save": "action",
  "alfred.instructions.list": "source",
  "alfred.instructions.retire": "action",
  "alfred.instructions.edit": "action",
  "alfred.todos.list": "source",
  "alfred.todos.dismiss": "action",
  "alfred.todos.suggest": "action",
  "integrations.calendar.refresh": "source",
  "integrations.weather.forecast": "source",
  "integrations.weather.warnings": "source",
  "integrations.web.search": "source",
  "integrations.web.fetch": "source",
  "alfred.notes.find": "source",
  "alfred.notes.get": "source",
  "alfred.notes.list": "source",
  "alfred.things.match": "source",
  "alfred.things.kinds": "source",
  "alfred.things.list": "source",
  "alfred.things.get": "source",
  "alfred.outputs.list": "source",
  "alfred.activity.list": "source",
  "alfred.record.find": "source",
  "alfred.record.get": "source",
  "alfred.artifacts.create": "action",
  "alfred.artifacts.append": "action",
  "alfred.artifacts.update": "action",
  "alfred.run.ask": "system",
  "system.code_run": "source",

  "mcp.call": "action",
  "mcp.list_tools": "system",
  "mcp.inspect_tool": "system",

  "integrations.sheets.appendValues": "action",

  "integrations.contacts.search": "source",
  "integrations.contacts.list": "source",
  "integrations.contacts.get": "source",

  "integrations.vercel.listProjects": "source",
  "integrations.vercel.listDeployments": "source",
  "integrations.vercel.redeploy": "action",
  "integrations.vercel.request": "source",
} satisfies Record<ToolName, ToolCategory>;

/** `null` for an unregistered name. */
export function toolCategoryOf(toolName: string): ToolCategory | null {
  if (isMergedToolName(toolName)) return MERGED_TOOL_NAMES[toolName].category;
  const name = currentToolName(toolName);

  return name === null ? null : TOOL_CATEGORIES[name];
}

/**
 * Whether a call of this tool writes, so a failed result counts as a failed action.
 * An unregistered name counts as a write: guessing "read" would hide a failure.
 */
export function isActionTool(toolName: string): boolean {
  return (toolCategoryOf(toolName) ?? "action") === "action";
}

/**
 * The label `title`, or `${action} in ${integration}` for an unregistered tool. A stored
 * tool name is an open string (`effectReceiptSchema` keeps a retired name parseable), so the
 * fallback formats it with the private `titleCaseSlug`. The position settles the ambiguity
 * that `humanizeSlug` refuses: the part before the dot goes through the registry, and the part
 * after it is an action, never an integration.
 */
export function humanizeToolName(toolName: string): string {
  const label = toolLabel(toolName);

  if (label !== null) return label.title;
  const separator = toolName.indexOf(".");
  const integration = separator > 0 ? toolName.slice(0, separator) : toolName;
  const action = separator > 0 ? toolName.slice(separator + 1) : "";

  return action
    ? `${titleCaseSlug(action)} in ${integrationDisplayName(integration)}`
    : integrationDisplayName(integration);
}

/** JSON with object keys sorted recursively, for stored hashes. Array order still counts. */
export function canonicalJson(value: unknown): string {
  return stringifyCanonical(value, new WeakSet<object>());
}

function stringifyCanonical(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return "null";

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- canonical JSON dispatches on the runtime type of an unknown value; the type name IS the serializer's branch key.
  const valueType = typeof value;

  if (valueType === "string") return JSON.stringify(value);

  // For a finite number, `JSON.stringify` and `String` produce the same text.
  if (valueType === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";

  if (valueType === "boolean") return value ? "true" : "false";

  if (valueType === "bigint") throw new TypeError("Cannot hash tool input containing bigint");

  if (valueType === "undefined" || valueType === "function" || valueType === "symbol") {
    return "null";
  }

  if (isIndexable(value)) {
    const toJSON: unknown = Reflect.get(value, "toJSON");

    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- `JSON.stringify` calls `toJSON` only when it is a function; the canonical form must match that check.
    if (typeof toJSON === "function") {
      return stringifyCanonical(toJSON.call(value), seen);
    }
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("Cannot hash circular tool input");
    seen.add(value);

    // An undefined, function, or symbol item renders as "null" through the scalar arms above.
    const items = value.map((item) => stringifyCanonical(item, seen));

    seen.delete(value);

    return `[${items.join(",")}]`;
  }

  if (isIndexable(value)) {
    const objectValue = value;

    if (seen.has(objectValue)) throw new TypeError("Cannot hash circular tool input");
    seen.add(objectValue);

    const entries = Object.keys(objectValue)
      .toSorted()
      .flatMap((key) => {
        const item: unknown = Reflect.get(objectValue, key);
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- `JSON.stringify` drops undefined, function and symbol members; the canonical form must drop the same members.
        const itemType = typeof item;

        if (itemType === "undefined" || itemType === "function" || itemType === "symbol") {
          return [];
        }

        return [`${JSON.stringify(key)}:${stringifyCanonical(item, seen)}`];
      });

    seen.delete(objectValue);

    return `{${entries.join(",")}}`;
  }

  return "null";
}

/** The 64-bit FNV-1a hash of a string, as 16 hex digits. The stored tool-call keys use it. */
export function fnv1a64(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;

  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }

  return hash.toString(16).padStart(16, "0");
}
