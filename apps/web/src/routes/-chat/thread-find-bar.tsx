import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";
import { cn } from "~/lib/utils";
import type { ThreadFind } from "./use-thread-find";

/**
 * The find bar above the feed. Enter goes to the next hit down the thread, Shift+Enter goes up,
 * and Escape closes. The count reads the synced messages, so it includes rows that are not rendered.
 *
 * The bar takes its own row above the scroller, not a layer over it, so it never hides a
 * message. The scroller gets shorter, and the reveal in `useThreadFind` measures that scroller.
 */
export function ThreadFindBar({ find }: { find: ThreadFind }) {
  const { query, matches, activeIndex, inputRef, setQuery, step, close } = find;
  const total = matches.length;
  const hasQuery = query.trim().length > 0;

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;

    if (event.key === "Enter") {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      // Stop here, so the rail's Escape handler on `window` does not close the rail too.
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };

  return (
    <search
      aria-label="Find in this chat"
      className={cn(
        "mt-2 mr-4 flex shrink-0 items-center gap-1 self-end py-1 pr-1 pl-2.5",
        "rounded-control border border-app-bg-3/60 bg-app-bg-1 shadow-[0_4px_16px_rgba(0,0,0,0.08)]",
        "animate-chat-in",
      )}
    >
      <Search size={14} aria-hidden className="shrink-0 text-app-fg-2" />
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Find in chat"
        aria-label="Find in chat"
        spellCheck={false}
        className="w-44 bg-transparent px-1 text-[13px] text-app-fg-4 outline-none placeholder:text-app-fg-2"
      />
      <span
        aria-live="polite"
        className="min-w-[4.5rem] shrink-0 text-right text-[11.5px] text-app-fg-2 tabular-nums"
      >
        {hasQuery ? (total === 0 ? "No results" : `${activeIndex + 1} of ${total}`) : null}
      </span>
      <FindButton
        label="Previous match (Shift+Enter)"
        disabled={total === 0}
        onClick={() => step(-1)}
      >
        <ChevronUp size={15} />
      </FindButton>
      <FindButton label="Next match (Enter)" disabled={total === 0} onClick={() => step(1)}>
        <ChevronDown size={15} />
      </FindButton>
      <FindButton label="Close (Escape)" onClick={close}>
        <X size={14} />
      </FindButton>
    </search>
  );
}

function FindButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean | undefined;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex size-7 items-center justify-center rounded-control-sm",
        "text-app-fg-2 hover:bg-app-bg-2 hover:text-app-fg-4",
        "outline-none focus-visible:ring-2 focus-visible:ring-app-purple-3",
        "disabled:opacity-40 disabled:hover:bg-transparent",
      )}
    >
      {children}
    </button>
  );
}
