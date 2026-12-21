/**
 * The per-run budget of `integrations.web.fetch` (harness.md decision 28: "the `fetch_url` cap
 * for each run, with no repeat (#1885)"). One count and one set of fetched URLs for each run,
 * shared by every path that runs the tool: a direct call, and the nested read of a script.
 * Both dispatch the same tool, so both meet the same check here.
 *
 * The run holds its count in the worker process. A resumed run counts its fetches again, which
 * can only lower the cap, and a restart drops the repeat set, which only allows a repeat the run
 * already made.
 */

/** The most pages that one run fetches. Bounds the egress of one scheduled run: the composer reads a few pages per source, and a loop must stop at the cap. */
export const FETCH_URL_RUN_CAP = 24;

/** The outcome of the budget check for one fetch. */
export type FetchBudgetRefusal =
  | { ok: true }
  | { ok: false; reason: "run_fetch_cap" | "repeat_fetch"; message: string };

/** A URL key that a small textual change cannot hide: no scheme, no final slash, host lower-cased. */
function urlKey(url: string): string | null {
  if (!URL.canParse(url)) return null;

  const parsed = new URL(url);
  let key = `${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;

  if (parsed.search) key += parsed.search;

  return key;
}

const live = new Map<string, { count: number; urls: Set<string> }>();

/** The run ids that one process can hold. A run makes few calls, so a scan is cheap. */
const LIVE_RUNS_MAX = 256;

function entryOf(runId: string): { count: number; urls: Set<string> } {
  let entry = live.get(runId);

  if (entry === undefined) {
    for (const [key, seen] of live) {
      if (live.size < LIVE_RUNS_MAX) break;
      live.delete(key);
      void seen;
    }

    entry = { count: 0, urls: new Set() };
    live.set(runId, entry);
  }

  return entry;
}

/**
 * Whether this run may fetch `url` now. A fetch that passes takes one of the run's slots, so the
 * count rises even when the page read fails: the request left Alfred either way.
 */
export function checkRunFetch(runId: string, url: string): FetchBudgetRefusal {
  const entry = entryOf(runId);

  if (entry.count >= FETCH_URL_RUN_CAP) {
    return {
      ok: false,
      reason: "run_fetch_cap",
      message: `This run has reached its limit of ${FETCH_URL_RUN_CAP} web page reads. Use the pages you already read.`,
    };
  }

  const key = urlKey(url);

  if (key !== null && entry.urls.has(key)) {
    return {
      ok: false,
      reason: "repeat_fetch",
      message:
        "This run already read that page. Reuse the earlier result instead of reading it again.",
    };
  }

  return { ok: true };
}

/** Record one fetch that the budget allowed, direct or nested. */
export function recordRunFetch(runId: string, url: string): void {
  const entry = entryOf(runId);

  entry.count += 1;

  const key = urlKey(url);

  if (key !== null) entry.urls.add(key);
}
