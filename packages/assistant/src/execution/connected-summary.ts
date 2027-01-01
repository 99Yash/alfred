import {
  integrationFromToolName,
  type IntegrationSlug,
  LIVE_PROVIDERS,
  type IntegrationAvailabilitySnapshot,
  type ToolName,
  type ToolRunContext,
} from "@alfred/contracts";
import { resolvePolicyMode } from "@alfred/assistant/action-policies";
import {
  listOwnedConnections,
  mcpScopeAdmits,
  mcpServerIdsAdmittedBy,
  readMcpConnectionAlerts,
  type McpServerScope,
} from "@alfred/assistant/connections/mcp";
import { selfSenderEmail } from "@alfred/integrations/google";
import { availableToolNamesByIntegration, codeRunIndexPaths } from "@alfred/assistant/tool-runtime";
import {
  isDeclaredScriptRead,
  toolAlwaysWaitsForApproval,
} from "@alfred/assistant/tool-runtime/approval-rule";
import { countMcpScriptReads, routeQuoteRun } from "@alfred/assistant/tool-runtime/route-quote";

/**
 * One line per connected integration for the system prompt (ADR-0053). Grounding only;
 * the dispatcher enforces access. Computed once per run so the prompt prefix stays cache-stable.
 */

const CONNECTED_LIST_RULES =
  "Treat this list as authoritative: do not offer or attempt an integration that is not on it. A line marks the calls that wait for the user's approval: each one shows the user an approval card, and that card is the confirmation. Any other call may run at once.";

/**
 * The owner's rule for each run and each source (2026-12-26; harness.md decision 32): what Alfred
 * stored starts a check, and the connected source gives the state now. It rides the list of the
 * connected services, so it needs no list of integrations of its own.
 */
const LIVE_STATE_RULE =
  "A mail, a notification, or a stored event about one of these services says what happened then. It does not show the state now. When the state now would change what you say or do, read it from the service first. Do not read it when the answer would not change. If the read fails, the state now is unknown: give the earlier state only as what the message said at its time, and say that you could not confirm it now.";

const CONNECTED_HEADER = `You are connected to these integrations right now — call each tool by its full path (for example integrations.contacts.search), and an MCP server's tools through mcp.call. ${CONNECTED_LIST_RULES} ${LIVE_STATE_RULE}`;

/**
 * ADR-0124: in a `code_run` run, a read is a host function of the script, not a direct call. The
 * header states the route rule, not a route: the approval settings can change during the run,
 * and dispatch decides the route of each call (amendment 2026-11-18). The write labels below stay
 * as confirmation hints (ADR-0069).
 */
const CONNECTED_HEADER_CODE_RUN = `You are connected to these integrations right now. Read from them inside system.code_run, where each read tool is an async function with its own name (for example integrations.contacts.search) and mcp.read reads an MCP server's tool. Some reads are direct calls: a read that waits for the user's approval (only a direct call shows the approval card), a read that returns file content, and an MCP tool whose read effect or output kind Alfred cannot confirm. Each search hit gives its current route and approval, and a refusal names the route. Call a write directly by its full path, and an MCP server's write through mcp.call. ${CONNECTED_LIST_RULES} ${LIVE_STATE_RULE}`;

const CONNECTED_READS_HEADER = `The connected services that this run can read now. ${LIVE_STATE_RULE}`;

/**
 * Alfred's own mail is not evidence (principle 5). Ingestion drops it, but a live search of a
 * mailbox returns it, and it fills the results. Empty when the send address is not known.
 */
function ownMailRule(): string {
  const address = selfSenderEmail();

  return address === null
    ? ""
    : ` Mail from ${address} is your own earlier briefings and alerts, so it is never evidence. Leave it out of each live mail search, for example with -from:${address} in Gmail.`;
}

const NO_INTEGRATIONS_TEXT =
  "You have no integrations connected right now. If the user asks about their email, calendar, files, or other connected data, tell them they need to connect it first — never pretend to have access you do not.";

/**
 * A live provider with no curated tool (GitHub, ADR-0125; Calendar, Drive, Docs, and Slides,
 * ADR-0126) gets a line only when it needs reauth. Its MCP connection line names its tools.
 */
export async function buildConnectedSummaryFromAvailability(
  userId: string,
  availability: IntegrationAvailabilitySnapshot,
  allowedIntegrations: readonly IntegrationSlug[],
  context: ToolRunContext,
): Promise<string> {
  const scriptReads = context.readPath === "code_run";
  // A `code_run` run hides its read tools, but the script still calls them by these names. So
  // the list uses the direct view of the same run, and the header says where a read runs.
  const { readPath: _readPath, ...directView } = context;

  const availableByIntegration = availableToolNamesByIntegration({
    availability,
    allowedIntegrations,
    context: directView,
  });

  const allowed = new Set(allowedIntegrations);
  const lines: string[] = [];

  for (const entry of LIVE_PROVIDERS) {
    if (allowed.size > 0 && !allowed.has(entry.slug)) continue;
    const access = availability.integrations.get(entry.slug);

    if (!access || access.health === null) continue;
    // Full tool names: with bare actions, the boss called `calendar` with an `action` argument.
    const tools = availableByIntegration.get(entry.slug) ?? [];

    // Credentials but no usable tools means reauth. A narrower scope can still allow some tools.
    if (tools.length === 0 && access.health === "needs_reauth") {
      lines.push(
        `- ${entry.slug} — ${entry.summaryBlurb} (needs reauth — tell the user to reconnect ${entry.slug}; don't call its tools yet)`,
      );
      continue;
    }

    if (tools.length > 0) {
      // In a `code_run` run, only the writes get a label: a run-start label on a read would
      // pick its route (ADR-0124 amendment 2026-11-18). Dispatch decides the route of each read.
      const approval = scriptReads
        ? await approvalLabel(
            userId,
            tools.filter((name) => !isDeclaredScriptRead(name)),
            "direct call",
          )
        : await approvalLabel(userId, tools, "call");

      const suffix = approval ? `. ${approval}` : "";
      lines.push(`- ${tools.join(", ")} — ${entry.summaryBlurb}${suffix}`);
    }
  }

  if (availableByIntegration.get("mcp")?.includes("mcp.call")) {
    // The same scope as discovery and the broker, so the list names only reachable servers.
    const scope = await mcpServerIdsAdmittedBy(userId, allowedIntegrations);
    lines.push(...(await mcpConnectionLines(userId, scope, scriptReads)));
  }

  if (lines.length === 0) return NO_INTEGRATIONS_TEXT;

  return [scriptReads ? CONNECTED_HEADER_CODE_RUN : CONNECTED_HEADER, ...lines].join("\n");
}

/** An MCP connection with at least one tool that a script of the run can read. */
export interface ReadableMcpConnection extends Pick<OwnedConnection, "id" | "label"> {
  readonly readableTools: number;
}

/**
 * The MCP connections that a background run can read now, in every integration of the user. A
 * connected server is not enough: `mcp.read` refuses a tool with no confirmed read class, and a
 * background run has nobody to approve a card. So a server with no readable tool is not here. A
 * connection whose stored credential does not open is not here also: its row can still say
 * `ready`, but the read fails until the owner repairs it. A `failed` row stays, because a later
 * read can open it again.
 */
export async function readableMcpConnections(
  userId: string,
  context: ToolRunContext,
): Promise<ReadableMcpConnection[]> {
  const scope = await mcpServerIdsAdmittedBy(userId, []);
  const run = routeQuoteRun({ userId, context, approvalThreadId: undefined });

  const [owned, alerts] = await Promise.all([
    listOwnedConnections(userId),
    readMcpConnectionAlerts(userId),
  ]);

  const unopenable = new Set(
    alerts.filter((alert) => alert.credentialUnopenable).map((alert) => alert.connectionId),
  );

  const connections = owned.filter(
    (connection) => isCallableConnection(connection, scope) && !unopenable.has(connection.id),
  );

  const counts = await countMcpScriptReads(
    run,
    connections.map(({ id }) => id),
  );

  return connections.flatMap(({ id, label }) => {
    const readableTools = counts.get(id);

    return readableTools === undefined ? [] : [{ id, label, readableTools }];
  });
}

/**
 * The connected services that a background run can read, for its request. `reads` is what the run
 * can call, so the text names no write, no approval, and no service that waits for a repair: the
 * run states a broken connection on its own path. Empty when the run can read no service.
 */
export function connectedReadsText(
  reads: readonly ToolName[],
  mcpConnections: readonly ReadableMcpConnection[],
): string {
  const lines = LIVE_PROVIDERS.flatMap((entry) => {
    const own = reads.filter((name) => integrationFromToolName(name) === entry.slug);

    return own.length === 0 ? [] : [`- ${own.join(", ")} — ${entry.summaryBlurb}`];
  });

  if (reads.includes("mcp.list_tools")) {
    for (const connection of mcpConnections) {
      lines.push(
        `- ${mcpConnectionName(connection)} — this run can read ${connection.readableTools} of its tools; find one with mcp.list_tools scoped to this connectionId, then read it with mcp.read`,
      );
    }
  }

  return lines.length === 0
    ? ""
    : [`${CONNECTED_READS_HEADER}${ownMailRule()}`, ...lines].join("\n");
}

/**
 * ADR-0130 decision 6: the host paths that the run's `system.code_run` index lists. These are the
 * read tools that the run can call, from the same direct view as the summary. The MCP discovery
 * reads and `mcp.read` are listed only when the summary names a callable MCP server. Computed
 * once per run with the summary, so the tool description stays cache-stable.
 */
export async function buildCodeRunIndexFromAvailability(
  userId: string,
  availability: IntegrationAvailabilitySnapshot,
  allowedIntegrations: readonly IntegrationSlug[],
  context: ToolRunContext,
): Promise<string[]> {
  return codeRunIndexPaths(
    await callableScriptReads(userId, availability, allowedIntegrations, context),
  );
}

/** The declared reads behind both the chat index and a background run's capabilities. */
export async function callableScriptReads(
  userId: string,
  availability: IntegrationAvailabilitySnapshot,
  allowedIntegrations: readonly IntegrationSlug[],
  context: ToolRunContext,
): Promise<ToolName[]> {
  const { readPath: _readPath, ...directView } = context;

  const availableByIntegration = availableToolNamesByIntegration({
    availability,
    allowedIntegrations,
    context: directView,
  });

  const mcpCallable =
    availableByIntegration.has("mcp") &&
    (await hasCallableMcpConnection(
      userId,
      await mcpServerIdsAdmittedBy(userId, allowedIntegrations),
    ));

  return [...availableByIntegration]
    .filter(([integration]) => integration !== "mcp" || mcpCallable)
    .flatMap(([, names]) => names.filter((name) => isDeclaredScriptRead(name)));
}

/** A connection that `mcpConnectionLines` names as callable: in scope, authorized, with tools. */
async function hasCallableMcpConnection(userId: string, scope: McpServerScope): Promise<boolean> {
  const connections = await listOwnedConnections(userId);

  return connections.some((connection) => isCallableConnection(connection, scope));
}

type OwnedConnection = Awaited<ReturnType<typeof listOwnedConnections>>[number];

function isCallableConnection(connection: OwnedConnection, scope: McpServerScope): boolean {
  return (
    mcpScopeAdmits(scope, connection.serverId) &&
    connection.status !== "auth_required" &&
    Boolean(connection.toolCount)
  );
}

function mcpConnectionName(connection: Pick<OwnedConnection, "id" | "label">): string {
  return `${JSON.stringify(connection.label)} MCP server (connectionId ${connection.id})`;
}

/**
 * Marks only the calls that always wait, so the label never claims a call runs at once: a
 * dynamic tier can still gate one (ADR-0088). Names the smaller group to save tokens. MCP lines
 * get no label, because `mcp.call` resolves its tier per remote tool.
 */
async function approvalLabel(
  userId: string,
  tools: readonly ToolName[],
  noun: "call" | "direct call",
): Promise<string | null> {
  const modes = await Promise.all(
    tools.map(async (name) => ({ name, mode: await resolvePolicyMode(userId, name) })),
  );

  const waits: ToolName[] = [];
  const others: ToolName[] = [];

  for (const { name, mode } of modes) {
    (toolAlwaysWaitsForApproval(name, mode) ? waits : others).push(name);
  }

  if (waits.length === 0) return null;

  if (others.length === 0) return `Every ${noun} waits for the user's approval.`;

  return waits.length <= others.length
    ? `These wait for the user's approval: ${waits.join(", ")}.`
    : `Every ${noun} waits for the user's approval except ${others.join(", ")}.`;
}

/**
 * One line per MCP connection. The curated registry does not list them, so without these
 * lines the header told the model that a connected server such as Railway did not exist.
 * `scope` is required: the header calls the list authoritative, so a server outside the run's
 * integrations must not appear.
 */
async function mcpConnectionLines(
  userId: string,
  scope: McpServerScope,
  scriptReads: boolean,
): Promise<string[]> {
  const lines: string[] = [];

  const howToCall = scriptReads
    ? "find one with system.search_tools, or with mcp.list_tools inside system.code_run, scoped to this connectionId. Each hit gives its route: script for mcp.read in a script, or direct for mcp.call"
    : "find one with system.search_tools or mcp.list_tools scoped to this connectionId, then call it through mcp.call";

  for (const connection of await listOwnedConnections(userId)) {
    if (!mcpScopeAdmits(scope, connection.serverId)) continue;

    const name = mcpConnectionName(connection);

    if (connection.status === "auth_required") {
      lines.push(
        `- ${name} (needs reauth — tell the user to reconnect it in Settings; don't call its tools yet)`,
      );
      continue;
    }

    if (!connection.toolCount) continue;

    // No route from the run-start policy (ADR-0124 amendment 2026-11-18): search quotes the
    // route of each hit, and dispatch decides it for each call.
    lines.push(`- ${name} — ${connection.toolCount} tools; ${howToCall}`);
  }

  return lines;
}
