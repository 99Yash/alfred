/**
 * Where a URL came from (ADR-0130 decision 3). `integrations.web.fetch` fetches a URL only when it
 * appears in the user's words or in an earlier tool result, so an injected instruction cannot
 * make the model put private text into a URL and send it out. Text that the model wrote never
 * counts: its replies, a compaction summary, a sub-agent brief, and a result that echoes the
 * model, such as a script's return value or a read of chat history or of a Note. Anthropic's server-side
 * `web_fetch` has the same rule (`url_not_in_prior_context`).
 *
 * The sources, as the owner settled them on 2026-11-19:
 * - The user's words: the user messages and their attachment text in the thread, and the brief
 *   of a workflow run, which the user activated.
 * - Tool results: each stored result of a read that declares `outsideText`, in the chat-turn
 *   runs of the thread, in the run, and in its parent run (a sub-agent). The transcript of a
 *   workflow run adds its trigger event. A read whose input picks the source, such as
 *   `alfred.record.find`, declares a rule over the input, so its stored input decides each
 *   result. A row of a merged tool (run-surface.md decision 26) maps to its current call first,
 *   so of the old names only `system.corpus_search` counts, as before the merge.
 */

import {
  currentToolName,
  isMergedToolName,
  mergedNamesOfTool,
  mergedToolCall,
  storedNamesOfTool,
} from "@alfred/contracts";
import { db, rowsFromExecute } from "@alfred/db";
import {
  actionStagings,
  agentRuns,
  CHAT_TURN_WORKFLOW_SLUG,
  chatAttachments,
  chatMessages,
  chatThreadRunMatch,
} from "@alfred/db/schemas";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { USER_NOTE_CHANGE_TAG } from "./history-reads";
import { getTool, listRegisteredTools } from "./internal/registry";
import { MCP_CALL_RISK_FLOOR } from "@alfred/assistant/tool-runtime/mcp";

/** The run that asks to fetch. */
export interface UrlProvenanceRun {
  userId: string;
  runId: string;
  /** The parent run of a sub-agent, or the run itself. */
  scratchpadRunId: string;
  /** The chat thread of the run, or the parent thread of a sub-agent. */
  approvalThreadId: string | undefined;
}

/**
 * Whether `url` appears in a source of the run. The match drops the scheme and the final `/`, so
 * "yashk.xyz" from the user allows "https://yashk.xyz/". The text around the match must end the
 * URL, so the model cannot add a host label, a path segment, or a query that the text lacks.
 */
export async function urlAppearsInPriorContext(
  run: UrlProvenanceRun,
  url: string,
): Promise<boolean> {
  const pattern = urlAppearancePattern(url);

  if (pattern === null) return false;

  const appears = (text: SQL) => sql`(${text}) ~ ${pattern}`;
  const { userId } = run;
  const lineage = [...new Set([run.runId, run.scratchpadRunId])];
  const threadId = run.approvalThreadId;
  const tools = outsideTextTools();

  // The runs whose tool results count: the run, its parent, and the chat turns of the thread.
  const resultRuns = sql`(
    select ${agentRuns.id} from ${agentRuns}
    where ${agentRuns.userId} = ${userId}
      and (${agentRuns.id} in ${lineage}
        ${
          threadId === undefined
            ? sql``
            : sql`or (${chatThreadRunMatch(agentRuns, { userId, threadId })})`
        })
  )`;

  const sources: SQL[] = [
    // A staged read. Only a confirmed read lowers the tier of `mcp.call` below its floor, so a
    // write, which can echo the model's input, never counts.
    sql`exists (
      select 1 from ${actionStagings}
      where ${actionStagings.userId} = ${userId}
        and ${actionStagings.runId} in ${resultRuns}
        and ${actionStagings.status} = 'executed'
        and (${actionStagings.toolName} in ${tools.declaredReads}
          or (${actionStagings.toolName} in ${tools.readsByInput}
            and ${actionStagings.riskTier} <> ${MCP_CALL_RISK_FLOOR}))
        and ${appears(sql`${actionStagings.executeResult}::text`)}
    )`,
    // A `fast_path` read writes no staging row. Its result is in the transcript of its run.
    sql`exists (
      select 1 from ${agentRuns},
        jsonb_array_elements(${agentRuns.transcript}) as message,
        jsonb_array_elements(message->'content') as part
      where ${agentRuns.id} in ${resultRuns}
        and message->>'role' = 'tool'
        and jsonb_typeof(message->'content') = 'array'
        and part->>'toolName' in ${tools.declaredReads}
        and ${appears(sql`(part->'output')::text`)}
    )`,
    // A workflow run: the brief that the user activated, and the trigger event in its transcript.
    // A chat turn and a sub-agent are left out: the model wrote a sub-agent brief.
    sql`exists (
      select 1 from ${agentRuns}
      where ${agentRuns.userId} = ${userId}
        and ${agentRuns.id} in ${lineage}
        and ${agentRuns.workflowSlug} <> ${CHAT_TURN_WORKFLOW_SLUG}
        and ${agentRuns.metadata}->'subAgent' is null
        and (${appears(sql`coalesce(${agentRuns.brief}, '')`)}
          or exists (
            select 1 from jsonb_array_elements(${agentRuns.transcript}) as message
            where jsonb_typeof(${agentRuns.transcript}) = 'array'
              and message->>'role' = 'user'
              and ${appears(withoutUserNote(sql`(message->'content')::text`))}
          ))
    )`,
  ];

  if (threadId !== undefined) {
    sources.push(
      sql`exists (
        select 1 from ${chatMessages}
        where ${chatMessages.userId} = ${userId}
          and ${chatMessages.threadId} = ${threadId}
          and ${chatMessages.role} = 'user'
          and ${appears(sql`${chatMessages.content}`)}
      )`,
      sql`exists (
        select 1 from ${chatAttachments}
        join ${chatMessages} on ${chatMessages.id} = ${chatAttachments.messageId}
        where ${chatMessages.userId} = ${userId}
          and ${chatMessages.threadId} = ${threadId}
          and ${chatMessages.role} = 'user'
          and ${appears(sql`coalesce(${chatAttachments.degradedText}, '')`)}
      )`,
    );
  }

  const result = await db().execute(sql`select (${sql.join(sources, sql` or `)}) as "appears"`);
  const [row] = rowsFromExecute(result, appearsRowSchema);

  if (row?.appears === true) return true;

  if (tools.byStoredInput.length === 0) return false;

  // A result whose stored input decides: read the calls that hold the URL, and apply the rule.
  const calls = await db().execute(sql`
    select distinct "toolName", "input" from (
      select ${actionStagings.toolName} as "toolName",
        coalesce(${actionStagings.decidedInput}, ${actionStagings.proposedInput}) as "input"
      from ${actionStagings}
      where ${actionStagings.userId} = ${userId}
        and ${actionStagings.runId} in ${resultRuns}
        and ${actionStagings.status} = 'executed'
        and ${actionStagings.toolName} in ${tools.byStoredInput}
        and ${appears(sql`${actionStagings.executeResult}::text`)}
      union all
      -- A transcript keeps the input on the assistant's tool-call part with the same id. With no
      -- such part, the input is null, and the result does not count.
      select part->>'toolName' as "toolName",
        (select tool_call->'input'
          from jsonb_array_elements(${agentRuns.transcript}) as call_message,
            jsonb_array_elements(${jsonArray(sql`call_message->'content'`)}) as tool_call
          where call_message->>'role' = 'assistant'
            and tool_call->>'type' = 'tool-call'
            and tool_call->>'toolCallId' = part->>'toolCallId'
          limit 1) as "input"
      from ${agentRuns},
        jsonb_array_elements(${agentRuns.transcript}) as message,
        jsonb_array_elements(${jsonArray(sql`message->'content'`)}) as part
      where ${agentRuns.id} in ${resultRuns}
        and message->>'role' = 'tool'
        and part->>'toolName' in ${tools.byStoredInput}
        and ${appears(sql`(part->'output')::text`)}
    ) as stored
  `);

  return rowsFromExecute(calls, storedCallRowSchema).some(({ toolName, input }) =>
    storedCallIsOutsideText(toolName, input),
  );
}

/**
 * The text with no change of the user Note. A run gets such a change as a user-role message, and a
 * Note never authorizes a URL. The words of a statement are escaped, so they cannot end the element.
 */
function withoutUserNote(text: SQL): SQL {
  const element = `<${USER_NOTE_CHANGE_TAG}>.*?</${USER_NOTE_CHANGE_TAG}>`;

  return sql`regexp_replace(${text}, ${element}, '', 'g')`;
}

const appearsRowSchema = z.object({ appears: z.boolean() });

const storedCallRowSchema = z.object({ toolName: z.string(), input: z.unknown() });

/** A jsonb value as an array, or `[]`, so `jsonb_array_elements` never fails on a scalar. */
function jsonArray(value: SQL): SQL {
  return sql`case when jsonb_typeof(${value}) = 'array' then ${value} else '[]'::jsonb end`;
}

/**
 * Whether the stored call of a `by_input` tool or a merged tool returned outside text. A merged
 * name maps to its current call (run-surface.md decision 26), and the current tool's rule decides,
 * so an old `system.search_context` row (a read of all sources) and an old
 * `system.read_chat_history` row do not count. An input that does not parse does not count.
 */
function storedCallIsOutsideText(storedName: string, input: unknown): boolean {
  const call = isMergedToolName(storedName)
    ? mergedToolCall(storedName, input)
    : { toolName: currentToolName(storedName), input };

  if (call.toolName === null) return false;

  const bound = getTool(call.toolName)?.bind(call.input);

  return bound?.success === true && bound.call.outsideText;
}

/** Tool names for the integrations.web.fetch sources. */
interface OutsideTextToolNames {
  /** Each holds at least one name, so `in (...)` is valid. */
  declaredReads: string[];
  readsByInput: string[];
  /** The names whose stored input decides: see {@link storedCallIsOutsideText}. Can be empty. */
  byStoredInput: string[];
}

/**
 * The tools whose stored read result counts, from their `outsideText` declaration. A declared
 * read always reads. A tool that reads by its input (`mcp.call`) counts only as a confirmed read.
 * A stage or a transcript from before the rename holds the old name (run-surface.md decision 16),
 * and its result is still evidence. A merged name and a `by_input` tool go to `byStoredInput`.
 */
function outsideTextTools(): OutsideTextToolNames {
  const declaredReads: string[] = [];
  const readsByInput: string[] = [];
  const byStoredInput = new Set<string>();

  for (const tool of listRegisteredTools()) {
    if (tool.outsideText === "never") continue;

    // An old merged tool can map to a call that does not count, so its input decides.
    for (const name of mergedNamesOfTool(tool.name)) byStoredInput.add(name);

    if (tool.outsideText === "by_input") {
      for (const name of storedNamesOfTool(tool.name)) byStoredInput.add(name);
    } else {
      (tool.codeModeRead ? declaredReads : readsByInput).push(...storedNamesOfTool(tool.name));
    }
  }

  // `in ()` is not valid SQL, so an empty list holds one name that no tool has.
  return {
    declaredReads: declaredReads.length > 0 ? declaredReads : [""],
    readsByInput: readsByInput.length > 0 ? readsByInput : [""],
    byStoredInput: [...byStoredInput],
  };
}

/** The characters of a host label, which must not come just before the match. */
const HOST_CHARS = "A-Za-z0-9.-";

/** The characters that continue a path segment or a value, which must not come just after it. */
const SEGMENT_CHARS = "A-Za-z0-9._~%-";

/**
 * The Postgres regular expression for one URL, or `null` for a URL with nothing after its
 * scheme. A neighbour on either side must not continue the URL. A `/`, a `?`, or a `&` may
 * follow, because a shorter URL than the text holds adds no data. A JSON escape (`\n`, `\r`,
 * `\t`) may come before, because a jsonb result is matched as JSON text. The host matches in
 * any case, because a host is not case-sensitive. The rest matches exactly, so the model cannot
 * add data by a change of case.
 */
function urlAppearancePattern(url: string): string | null {
  const key = url
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");

  if (key.length === 0) return null;

  const hostEnd = key.search(/[/?#]/);
  const host = hostEnd === -1 ? key : key.slice(0, hostEnd);
  const rest = hostEnd === -1 ? "" : key.slice(hostEnd);

  return (
    `(^|[^${HOST_CHARS}]|\\\\[nrt])` +
    `${anyCase(escapeRegex(host))}${escapeRegex(rest)}` +
    `($|[^${SEGMENT_CHARS}])`
  );
}

/** Each ASCII letter as a bracket of its two cases. The input is already escaped. */
function anyCase(escaped: string): string {
  return escaped.replace(
    /[A-Za-z]/g,
    (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`,
  );
}

/** Escape each character that a Postgres advanced regular expression gives a meaning. */
function escapeRegex(value: string): string {
  return value.replace(/[\\.^$*+?()[\]{}|]/g, "\\$&");
}
