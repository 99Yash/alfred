import type { SyncedChatMessage } from "@alfred/sync";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import {
  clearThreadFindHighlights,
  findThreadMatches,
  paintThreadFindHighlights,
  type ThreadFindMatch,
} from "./thread-find";

/** Space kept between a revealed hit and the scroller's top or bottom edge. */
const REVEAL_MARGIN_PX = 96;

/** Frames to wait for a far row to render before the reveal stops. */
const REVEAL_MAX_FRAMES = 20;

export interface ThreadFind {
  open: boolean;
  query: string;
  matches: readonly ThreadFindMatch[];
  /** Index into `matches`, or -1 with no hits. */
  activeIndex: number;
  inputRef: React.RefObject<HTMLInputElement | null>;
  setQuery: (query: string) => void;
  /** +1 moves down the thread, -1 moves up. Both wrap. */
  step: (delta: 1 | -1) => void;
  close: () => void;
}

/**
 * Find in the open thread. Virtuoso keeps only the rows near the view in the DOM, so the browser's
 * own find misses the rest. This searches the synced messages, scrolls the hit's row in with
 * `scrollToIndex`, and paints the rendered hits. ⌘F (Ctrl+F) opens it while the feed is mounted.
 */
export function useThreadFind({
  messages,
  virtuosoRef,
  scrollerElRef,
  firstVisibleIndex,
}: {
  messages: readonly SyncedChatMessage[];
  virtuosoRef: React.RefObject<VirtuosoHandle | null>;
  scrollerElRef: React.RefObject<HTMLElement | null>;
  /** The top row in view now, so a new query starts at the first hit from there down. */
  firstVisibleIndex: () => number;
}): ThreadFind {
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  // Each Enter bumps this, so a step to the same hit (one hit in total) still scrolls to it.
  const [navigation, setNavigation] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const matches = useMemo(
    () => (open ? findThreadMatches(messages, query) : []),
    [open, messages, query],
  );

  const clampedIndex = matches.length === 0 ? -1 : Math.min(activeIndex, matches.length - 1);
  const active = clampedIndex >= 0 ? (matches[clampedIndex] ?? null) : null;
  const activeKey = active ? `${navigation}:${active.messageId}:${active.occurrence}` : null;

  const setQuery = useCallback(
    (next: string) => {
      setQueryState(next);
      const nextMatches = findThreadMatches(messages, next);
      const from = firstVisibleIndex();
      const start = nextMatches.findIndex((match) => match.index >= from);
      setActiveIndex(nextMatches.length === 0 ? -1 : start === -1 ? nextMatches.length - 1 : start);
      setNavigation((n) => n + 1);
    },
    [messages, firstVisibleIndex],
  );

  const step = useCallback(
    (delta: 1 | -1) => {
      const total = matches.length;

      if (total === 0) return;
      setActiveIndex((clampedIndex + delta + total) % total);
      setNavigation((n) => n + 1);
    },
    [matches.length, clampedIndex],
  );

  const close = useCallback(() => setOpen(false), []);

  // ⌘F while a dialog has focus stays with the dialog. The palette and the lightbox are dialogs.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey) return;

      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f") return;

      if (event.target instanceof Element && event.target.closest('[role="dialog"]')) return;
      event.preventDefault();
      setOpen(true);
      // Already open: the effect below does not run again, so focus here.
      inputRef.current?.focus();
      inputRef.current?.select();
    };

    window.addEventListener("keydown", onKey);

    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open]);

  const repaint = useEffectEvent((): Range | null => {
    const scroller = scrollerElRef.current;

    return scroller ? paintThreadFindHighlights(scroller, query, active) : null;
  });

  // Place the hit itself once its row is in the DOM. `false` means the row is not rendered yet.
  const revealActive = useEffectEvent((key: string): boolean => {
    const scroller = scrollerElRef.current;

    // A newer step owns the scroll now.
    if (!scroller || key !== activeKey) return true;
    const rect = repaint()?.getBoundingClientRect();

    if (!rect || rect.height === 0) return false;
    const view = scroller.getBoundingClientRect();

    // A long row puts its hit outside the view even after `align: "center"`.
    if (rect.top < view.top + REVEAL_MARGIN_PX || rect.bottom > view.bottom - REVEAL_MARGIN_PX) {
      scroller.scrollTop += rect.top - (view.top + view.height / 2 - rect.height / 2);
    }

    return true;
  });

  // Bring the active hit's row into the DOM, then place the hit. Virtuoso applies the jump after
  // this commit, and a far jump measures rows for a few frames, so the reveal tries each frame.
  const scrollToActive = useEffectEvent((key: string) => {
    if (!active) return;
    virtuosoRef.current?.scrollToIndex({ index: active.index, align: "center", behavior: "auto" });
    let attempt = 0;

    function tryReveal(): void {
      if (!revealActive(key) && attempt++ < REVEAL_MAX_FRAMES) requestAnimationFrame(tryReveal);
    }

    requestAnimationFrame(() => requestAnimationFrame(tryReveal));
  });

  useEffect(() => {
    if (activeKey) scrollToActive(activeKey);
  }, [activeKey]);

  // Rows mount and stream as the list scrolls, so repaint on each DOM change (once a frame).
  useEffect(() => {
    const scroller = scrollerElRef.current;

    if (!open || !scroller) return;
    let frame = 0;

    const observer = new MutationObserver(() => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        repaint();
      });
    });

    observer.observe(scroller, { childList: true, subtree: true, characterData: true });
    repaint();

    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      clearThreadFindHighlights();
    };
  }, [open, scrollerElRef]);

  // A query with no hits has no active key, so the reveal does not run; clear the old paint here.
  useEffect(() => {
    if (open) repaint();
  }, [open, query]);

  return {
    open,
    query,
    matches,
    activeIndex: clampedIndex,
    inputRef,
    setQuery,
    step,
    close,
  };
}
