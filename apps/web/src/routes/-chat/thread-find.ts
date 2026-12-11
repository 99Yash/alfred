import { collapseWhitespace } from "@alfred/contracts";
import type { SyncedChatMessage } from "@alfred/sync";
import { MESSAGE_ID_ATTR } from "./use-question-anchor";

/** One hit: the row that holds it, and which hit it is inside that row. */
export interface ThreadFindMatch {
  messageId: string;
  /** The row index in the feed, for Virtuoso's `scrollToIndex`. */
  index: number;
  /** 0 for the first hit in the row, 1 for the next, and so on. */
  occurrence: number;
}

const HIGHLIGHT_ALL = "thread-find";

const HIGHLIGHT_ACTIVE = "thread-find-active";

/**
 * The message text as the reader sees it, near enough: the common inline markdown
 * marks go, a link keeps its label, and whitespace runs read as one space.
 * The count then agrees with the rendered highlights for most replies.
 */
function findableText(content: string): string {
  return collapseWhitespace(
    content
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^\s{0,3}(?:#{1,6}|>+|[-*+]|\d+[.)])\s+/gm, "")
      .replace(/\*\*|__|~~|`/g, ""),
  );
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;

  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    count++;
  }

  return count;
}

/** Every hit for `query` in the thread, oldest first. Case-insensitive. */
export function findThreadMatches(
  messages: readonly SyncedChatMessage[],
  query: string,
): ThreadFindMatch[] {
  const needle = query.trim().toLocaleLowerCase();

  if (needle.length === 0) return [];
  const matches: ThreadFindMatch[] = [];

  messages.forEach((message, index) => {
    const count = countOccurrences(findableText(message.content).toLocaleLowerCase(), needle);

    for (let occurrence = 0; occurrence < count; occurrence++) {
      matches.push({ messageId: message.id, index, occurrence });
    }
  });

  return matches;
}

function highlightRegistry(): HighlightRegistry | null {
  return typeof CSS !== "undefined" && "highlights" in CSS ? CSS.highlights : null;
}

/** Ranges for each hit in one rendered row. A hit that crosses an element edge is not found. */
function rowRanges(row: Element, needle: string): Range[] {
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent?.toLocaleLowerCase() ?? "";

    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      ranges.push(range);
    }
  }

  return ranges;
}

/**
 * Paint each hit in the rendered rows with the CSS Custom Highlight API, so React's DOM stays
 * untouched. Virtuoso renders only a window of rows, so the caller runs this again as rows mount.
 * Returns the active hit's range, or `null` when its row is not rendered.
 */
export function paintThreadFindHighlights(
  scroller: HTMLElement,
  query: string,
  active: ThreadFindMatch | null,
): Range | null {
  const registry = highlightRegistry();
  const needle = query.trim().toLocaleLowerCase();

  if (!registry) return null;

  if (needle.length === 0) {
    clearThreadFindHighlights();

    return null;
  }

  const all: Range[] = [];
  let activeRange: Range | null = null;

  for (const row of scroller.querySelectorAll(`[${MESSAGE_ID_ATTR}]`)) {
    const ranges = rowRanges(row, needle);

    if (active && row.getAttribute(MESSAGE_ID_ATTR) === active.messageId) {
      // The markdown count and the rendered text can differ; then take the last rendered hit.
      activeRange = ranges[Math.min(active.occurrence, ranges.length - 1)] ?? null;
    }

    all.push(...ranges);
  }

  registry.set(HIGHLIGHT_ALL, new Highlight(...all.filter((range) => range !== activeRange)));

  if (activeRange) registry.set(HIGHLIGHT_ACTIVE, new Highlight(activeRange));
  else registry.delete(HIGHLIGHT_ACTIVE);

  return activeRange;
}

export function clearThreadFindHighlights(): void {
  const registry = highlightRegistry();
  registry?.delete(HIGHLIGHT_ALL);
  registry?.delete(HIGHLIGHT_ACTIVE);
}
