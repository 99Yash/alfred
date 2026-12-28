/**
 * The per-run budget of `integrations.web.fetch` (ADR-0136 decision 4, #1885): a cap, and no
 * repeat. A direct call and the nested read of a script dispatch the same tool under the same run
 * id, so both take a slot here. A chat turn is one run, so the budget starts again on each turn.
 *
 * A workflow run and its sub-agents share one cap, so a run cannot pass it through a sub-agent. The
 * sub-agent of a chat turn has its own cap, because research needs more pages (owner, 2026-12-28).
 * The repeat rule stays on the one run: a sub-agent cannot see a page that another run read.
 *
 * The count is on the run's staging rows. An admitted fetch marks its own row, so a restart,
 * another worker, or a reclaim reads the same count. A rerun of an admitted call finds its own
 * mark and takes no second slot.
 */

import { db } from "@alfred/db";
import { sha256Hex } from "@alfred/db/hash";
import { actionStagings, agentRuns } from "@alfred/db/schemas";
import { and, eq, inArray, like, sql } from "drizzle-orm";

/** The most pages that one run fetches. Bounds the egress of one scheduled run: the composer reads a few pages per source, and a loop must stop at the cap. */
const FETCH_URL_RUN_CAP = 24;

/** The outcome of the budget check for one fetch. */
export type FetchBudgetRefusal =
  | { ok: true }
  | { ok: false; reason: "run_fetch_cap" | "repeat_fetch"; message: string };

/** The mark of an admitted fetch in `provider_ref`. A fetch makes no provider object, so the column is free. */
const SLOT_PREFIX = "web-fetch:";

/** A URL key that a small textual change cannot hide: no scheme, no final slash, host lower-cased. */
function urlKey(url: string): string {
  if (!URL.canParse(url)) return url;

  const parsed = new URL(url);

  return `${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`;
}

/** A hash, because the URL can hold a credential that the staging row must not keep. */
function slotOf(url: string): string {
  return `${SLOT_PREFIX}${sha256Hex(urlKey(url))}`;
}

/**
 * Take one of the run's slots for `url`, before the request leaves Alfred. The slot stays taken
 * when the page read fails. The lock puts the parallel fetches under one cap in order, so they cannot
 * pass the cap or read one page two times.
 */
export async function claimRunFetch(fetch: {
  userId: string;
  runId: string;
  /** The parent run of a sub-agent, else `runId` (`ToolExecuteContext.scratchpadRunId`). */
  parentRunId: string;
  /** Set for a chat turn and its sub-agents (`ToolExecuteContext.approvalThreadId`). */
  chatThreadId: string | undefined;
  stagingId: string;
  url: string;
}): Promise<FetchBudgetRefusal> {
  const { runId, stagingId } = fetch;
  const sharesCap = fetch.chatThreadId === undefined;
  const capRunId = sharesCap ? fetch.parentRunId : runId;
  const slot = slotOf(fetch.url);

  return db().transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`fetch-budget:${capRunId}`}, 0))`,
    );

    const children = sharesCap
      ? await tx
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.userId, fetch.userId),
              // Inline, as in `claim-evidence.ts`: an import from `execution` adds a module cycle.
              sql`${agentRuns.metadata}->'subAgent'->>'parentRunId' = ${capRunId}`,
            ),
          )
      : [];

    const taken = await tx
      .select({
        stagingId: actionStagings.id,
        runId: actionStagings.runId,
        slot: actionStagings.providerRef,
      })
      .from(actionStagings)
      .where(
        and(
          inArray(actionStagings.runId, [capRunId, ...children.map((child) => child.id)]),
          like(actionStagings.providerRef, `${SLOT_PREFIX}%`),
        ),
      );

    if (taken.some((row) => row.stagingId === stagingId)) return { ok: true };

    if (taken.length >= FETCH_URL_RUN_CAP) {
      return {
        ok: false,
        reason: "run_fetch_cap",
        message: `This run has reached its limit of ${FETCH_URL_RUN_CAP} web page reads. Use the pages you already read.`,
      };
    }

    if (taken.some((row) => row.runId === runId && row.slot === slot)) {
      return {
        ok: false,
        reason: "repeat_fetch",
        message:
          "This run already read that page. Reuse the earlier result instead of reading it again.",
      };
    }

    const marked = await tx
      .update(actionStagings)
      .set({ providerRef: slot })
      .where(and(eq(actionStagings.id, stagingId), eq(actionStagings.runId, runId)))
      .returning({ id: actionStagings.id });

    // Fail closed: a fetch that the run cannot count must not leave Alfred.
    if (marked.length === 0) {
      throw new Error(
        `[fetch-budget] no staging row to count (run=${runId}, staging=${stagingId})`,
      );
    }

    return { ok: true };
  });
}
