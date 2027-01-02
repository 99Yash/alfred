/**
 * `system.code_run`: the script read path (ADR-0124). One read-only script whose host functions are
 * the `codeModeRead` tools, `mcp.read`, and the clock `alfred.run.now()`. Each read is a nested dispatch,
 * so it keeps its gate, its staging row, and its span. Available only when the user's flag is on.
 */

import {
  codeRunInput,
  mcpCallInput,
  mergeConnectNudges,
  toReadEvidence,
  type ChatConnectNudge,
  type IntegrationSlug,
  type JsonValue,
  type ReadEvidenceRef,
  type ScriptSource,
} from "@alfred/contracts";
import type { Fix } from "@alfred/contracts/app-errors";
import {
  liveTool,
  readResult,
  type ReadResult,
  type RegisteredTool,
} from "@alfred/assistant/tool-runtime";
import { readCurrentMcpCatalogRevision } from "@alfred/assistant/tool-runtime/mcp";
import { evaluateToolRunContext, type HostCallEntry } from "../registry";
import { readHostBindings, runNowBinding } from "../../code-mode/host-bindings";
import { codeRunDescription } from "../../code-mode/index-text";
import {
  runReadProgram,
  type ReadProgramFailure,
  type ReadProgramOutcome,
} from "../../code-mode/run-read-program";
import { scriptSources } from "../../code-mode/script-sources";
import { MCP_CALL_EVIDENCE_STORE } from "../../item-evidence";
import { approvalCauseFact, type ApprovalCauseFact } from "../../approval-rule";
import { RESULT_HANDLE_EVIDENCE_STORE } from "./load-result";
import { currentTimeSnapshot } from "./system";

/**
 * What the model reads. `reads` counts the host calls; `failed` includes `tool_error` results.
 * `sources` are the web pages that the script's reads returned, taken from the evidence record on
 * the host side, so the guest value cannot add to them or remove them. They do not depend on the
 * script's status: a later failure keeps the pages of the reads that succeeded.
 */
export type CodeRunResult = (
  | { status: "completed"; value: JsonValue }
  | { status: ReadProgramFailure; message: string }
) & {
  reads: ReadCounts;
  /** Failed, partial or fallback reads, including when the script returned only the value. */
  gaps?: Array<{ path: string; reasons: string[] }>;
  sources?: ScriptSource[];
  /** Pages left out above the count or byte cap of `sources`. */
  omittedSources?: number;
  /**
   * The reads that wait for the user's approval: the reason and the settings that remove each card
   * (ADR-0130 amendment (c)). From the host ledger, so a script that omits `needs_approval` does
   * not lose them. One entry per tool, at most `MAX_APPROVAL_FACTS`.
   */
  approvals?: ApprovalCauseFact[];
  /**
   * Repairs from the host ledger (ADR-0138 amendment 2026-12-07, decision 2). A script can
   * return one account's results and omit another account's failure. Each repair stays here.
   */
  repairs?: ChatConnectNudge[];
  /**
   * The reads that refused, one fact each, in request order and at most {@link MAX_REFUSAL_FACTS}
   * (harness.md decision 29: a failed read is a fact that the run gets). From the host ledger, so
   * a script that omits the refusals still names each failed source and its recovery.
   */
  refusals?: CodeRunRefusalFact[];
  /**
   * The oldest fetch time of the stored results that the script read with `alfred.run.result`,
   * from the host ledger. The park step gives the value this fetch time, so data from an earlier
   * turn does not look new (ADR-0130 decision 7).
   */
  loadedFetchedAt?: string;
};

/** A bound on the approval facts of one script, so a loop over many gated reads stays small. */
const MAX_APPROVAL_FACTS = 5;

/** A bound on the refusal facts of one script, so a loop over many refused reads stays small. */
const MAX_REFUSAL_FACTS = 10;

/**
 * One read that did not execute, named by its host path. `refused` is the catalog code of a read
 * that failed, else the host refusal kind. `fix` is the recovery to act on, and `integration` the
 * target of a `connect` or `reconnect` fix. `connectionId` tells two MCP servers apart, because
 * they share one path. `message` is the catalog text of a failure whose fix is `none`: with no
 * action in `fix`, only the text says what to do and which service failed.
 */
export interface CodeRunRefusalFact {
  path: string;
  refused: string;
  fix: Fix["kind"];
  integration?: IntegrationSlug;
  connectionId?: string;
  message?: string;
}

interface ReadCounts {
  total: number;
  failed: number;
}

/** Built at boot from the registered read tools, so the index lists exactly them. */
export function codeRunTool(readTools: readonly RegisteredTool[]): RegisteredTool {
  return liveTool({
    integration: "system",
    name: "system.code_run",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    availability: { codeModeReadPath: true },
    description: codeRunDescription(readTools),
    discovery: {
      title: "Read with a script",
      aliases: ["code mode", "run a script", "read many", "batch read"],
      tags: ["read", "script", "code"],
      verbs: ["read", "run", "fetch", "summarize"],
    },
    inputSchema: codeRunInput,
    execute: async (input, ctx): Promise<ReadResult<CodeRunResult>> => {
      const { hostRead, hostCalls } = ctx;

      // Dispatch sets both on every call it runs. A direct `execute` has no gate to nest under,
      // and no commit to save the record with.
      if (!hostRead || !hostCalls) {
        throw new Error("[code-mode] system.code_run ran outside dispatch");
      }

      // Dispatch saves the ledger with this call's result (ADR-0124 amendment 2026-11-18).
      const outcome = await runReadProgram({
        source: input.source,
        // One pass, one set of catalog pins (ADR-0116 amendment 2026-11-18).
        hosts: [
          ...readHostBindings({
            // An uncapped chat still has no host function for a briefing-only read.
            readTools: readTools.filter(
              (tool) =>
                evaluateToolRunContext(tool, { ...ctx.runContext, readPath: "code_run_host" })
                  .available,
            ),
            allowedTools: ctx.allowedTools,
            hostRead,
            readCatalogRevision: (connectionId) =>
              readCurrentMcpCatalogRevision({ userId: ctx.userId, connectionId }),
          }),
          // The same snapshot and zone as `alfred.run.now` (ADR-0130 decision 7).
          runNowBinding(() => currentTimeSnapshot(ctx.timezone)),
        ],
        ledger: hostCalls,
        runId: ctx.runId,
        // The caller's signal closes the read queue, so no queued read starts after the run that
        // asked for it is cancelled (#286). A read in flight keeps its own deadline.
        ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
      });

      // Only the host can establish which documents and MCP responses a script read. Keep those
      // references beside the result, including on replay, even if the guest returned no ids.
      const delivered = outcome.ledger
        .filter((entry) => entry.kind === "executed")
        .flatMap((entry) => entry.evidence?.refs ?? [])
        .filter(
          (ref) =>
            ref.kind === "record" &&
            (ref.store === "documents" || ref.store === MCP_CALL_EVIDENCE_STORE),
        );

      return readResult(codeRunResult(outcome), toReadEvidence(delivered));
    },
    readEvidence: "returned_by_execute",
    effects: ({ output }) => ({
      ...(output.sources
        ? {
            scriptSources: {
              sources: output.sources,
              ...(output.omittedSources ? { omitted: output.omittedSources } : {}),
            },
          }
        : {}),
      ...(output.repairs ? { connectNudges: output.repairs } : {}),
    }),
    // ADR-0124 instrumentation: script success, and failed reads in scripts that returned.
    spanFacts: ({ output }) => ({
      metadata: {
        codeRunOutcome: output.status,
        hostCalls: output.reads.total,
        hostCallsFailed: output.reads.failed,
      },
    }),
  });
}

export function codeRunResult(outcome: ReadProgramOutcome): CodeRunResult {
  const reads = readCounts(outcome.ledger);
  const { sources, omitted: aboveCaps } = scriptSources(webRefsOf(outcome.ledger));
  // Pages whose reference did not fit its schema (a URL above the cap) are omitted too.
  const omitted = aboveCaps + omittedPagesOf(outcome.ledger);

  const approvals = approvalFactsOf(outcome.ledger);
  const repairs = repairsOf(outcome.ledger);
  const refusals = refusalFactsOf(outcome.ledger);
  const loadedFetchedAt = oldestLoadedFetchOf(outcome.ledger);

  const gaps = outcome.ledger
    .toSorted((a, b) => a.index - b.index)
    .flatMap(({ path, evidence }) => {
      const reasons = evidence?.coverage?.gaps;

      return reasons ? [{ path, reasons }] : [];
    });

  const pages = {
    ...(gaps.length ? { gaps } : {}),
    ...(sources.length > 0 ? { sources } : {}),
    ...(omitted > 0 ? { omittedSources: omitted } : {}),
    ...(approvals.length > 0 ? { approvals } : {}),
    ...(repairs.length > 0 ? { repairs } : {}),
    ...(refusals.length > 0 ? { refusals } : {}),
    ...(loadedFetchedAt ? { loadedFetchedAt } : {}),
  };

  if (outcome.status === "completed") {
    return { status: "completed", value: outcome.value, reads, ...pages };
  }

  return { status: outcome.status, message: outcome.message, reads, ...pages };
}

/**
 * The approval facts of the reads that waited for a card, in request order: one per tool,
 * governing integration, server tool, and cause. So `mcp.call` on two providers, or on two tools
 * of one server, stays two facts, and two causes of one tool stay two facts. Each server tool has
 * its own rule (ADR-0130 amendment (c)), so the model must see each one.
 */
function approvalFactsOf(ledger: readonly HostCallEntry[]): ApprovalCauseFact[] {
  const byRule = new Map<string, ApprovalCauseFact>();

  for (const entry of ledger.toSorted((a, b) => a.index - b.index)) {
    const cause = entry.approvalCause;

    if (cause === undefined) continue;

    const { reason } = cause;

    const rule =
      reason.cause === "high_risk"
        ? ""
        : `${reason.integration}:${reason.serverTool?.connectionId ?? ""}:${reason.serverTool?.remoteName ?? ""}`;

    const key = `${reason.toolName}:${rule}:${reason.cause}`;

    if (!byRule.has(key)) byRule.set(key, approvalCauseFact(cause));
  }

  return [...byRule.values()].slice(0, MAX_APPROVAL_FACTS);
}

/** Repairs from all reads, in request order, one for each distinct need on a target. */
function repairsOf(ledger: readonly HostCallEntry[]): ChatConnectNudge[] {
  const byTarget = new Map<string, ChatConnectNudge>();

  for (const entry of ledger.toSorted((a, b) => a.index - b.index)) {
    mergeConnectNudges(byTarget, entry.connectNudges ?? []);
  }

  return [...byTarget.values()];
}

/**
 * The reads that did not execute, in request order (harness.md decision 29). A read that executed
 * with `ok: false` is not here: its value crossed, so the script saw it. A read that did not
 * settle, or that failed inside the host, has no fix to act on, so it is not here either.
 */
function refusalFactsOf(ledger: readonly HostCallEntry[]): CodeRunRefusalFact[] {
  const facts: CodeRunRefusalFact[] = [];

  for (const entry of ledger.toSorted((a, b) => a.index - b.index)) {
    if (
      entry.kind === "executed" ||
      entry.kind === "tool_error" ||
      entry.kind === "unfinished" ||
      entry.fix === undefined
    ) {
      continue;
    }

    const connectionId = mcpConnectionIdOf(entry);

    facts.push({
      path: entry.path,
      refused: entry.code ?? entry.kind,
      fix: entry.fix,
      ...(entry.integration ? { integration: entry.integration } : {}),
      ...(connectionId ? { connectionId } : {}),
      // Only a coded refusal has catalog text. Any other message can hold text from outside.
      ...(entry.fix === "none" && entry.code && entry.message ? { message: entry.message } : {}),
    });

    if (facts.length >= MAX_REFUSAL_FACTS) break;
  }

  return facts;
}

/** The MCP connection of a nested `mcp.call`. Undefined for every other read. */
function mcpConnectionIdOf({ call }: HostCallEntry): string | undefined {
  if (call?.toolName !== "mcp.call") return undefined;

  return mcpCallInput.safeParse(call.input).data?.connectionId;
}

/** The oldest `version` of a stored result that a load delivered: its ISO fetch time. */
function oldestLoadedFetchOf(ledger: readonly HostCallEntry[]): string | undefined {
  const times = ledger
    .filter((entry) => entry.kind === "executed")
    .flatMap((entry) => entry.evidence?.refs ?? [])
    .flatMap((ref) =>
      ref.kind === "record" && ref.store === RESULT_HANDLE_EVIDENCE_STORE && ref.version
        ? [ref.version]
        : [],
    )
    .toSorted();

  return times[0];
}

/** The web references of the reads that executed, in request order. */
function webRefsOf(ledger: readonly HostCallEntry[]): Extract<ReadEvidenceRef, { kind: "web" }>[] {
  return ledger
    .filter((entry) => entry.kind === "executed")
    .toSorted((a, b) => a.index - b.index)
    .flatMap((entry) => entry.evidence?.refs ?? [])
    .filter((ref) => ref.kind === "web");
}

function omittedPagesOf(ledger: readonly HostCallEntry[]): number {
  return ledger
    .filter((entry) => entry.kind === "executed")
    .reduce((sum, entry) => sum + (entry.evidence?.omittedPages ?? 0), 0);
}

function readCounts(ledger: readonly HostCallEntry[]): ReadCounts {
  return {
    total: ledger.length,
    failed: ledger.filter((entry) => entry.kind !== "executed").length,
  };
}
