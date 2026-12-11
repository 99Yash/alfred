import { useNavigate } from "@tanstack/react-router";
import {
  Brain,
  CornerDownLeft,
  Library,
  MessageSquare,
  NotebookPen,
  Plug,
  Search,
  Settings2,
  ShieldCheck,
  SquarePen,
  Workflow,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { RecentThread } from "~/lib/shell/thread-view-model";
import type { FileRoutesByTo } from "~/routeTree.gen";
import { cn } from "~/lib/utils";

/** ⌘K palette over commands and recent threads. Mounted only while open, so state starts fresh. */

export interface SearchPaletteProps {
  onClose: () => void;
  /** Empty hides the "Recent chats" group. */
  recentThreads?: ReadonlyArray<RecentThread> | undefined;
}

/** A route with no path params, so `navigate({ to })` needs nothing more. */
type StaticRoutePath = Exclude<keyof FileRoutesByTo, `${string}$${string}`>;

interface PaletteItemBase {
  id: string;
  label: string;
  hint?: string | undefined;
  icon: LucideIcon;
  /** Matched besides the label. */
  keywords?: string | undefined;
  /** Shown when the row is not selected. */
  kbd?: string | undefined;
}

/** Each command names its route, so a command that goes nowhere does not compile. */
interface CommandItem extends PaletteItemBase {
  kind: "command";
  to: StaticRoutePath;
}

interface ThreadItem extends PaletteItemBase {
  kind: "thread";
  /** Opens `/chat/$threadId`. */
  threadId: string;
}

type PaletteItem = CommandItem | ThreadItem;

const COMMANDS: ReadonlyArray<CommandItem> = [
  {
    id: "new-chat",
    kind: "command",
    label: "New chat",
    hint: "Start a fresh thread",
    icon: SquarePen,
    to: "/chat",
    keywords: "compose ask alfred",
    kbd: "⌘J",
  },
  {
    id: "integrations",
    kind: "command",
    label: "Integrations",
    hint: "Connect or manage providers",
    icon: Plug,
    to: "/integrations",
    keywords: "gmail calendar slack github drive",
  },
  {
    id: "workflows",
    kind: "command",
    label: "Workflows",
    hint: "Scheduled and triggered runs",
    icon: Workflow,
    to: "/workflows",
    keywords: "automation cron triggers",
  },
  {
    id: "skills",
    kind: "command",
    label: "Skills",
    hint: "Tools Alfred can call",
    icon: Wrench,
    to: "/skills",
    keywords: "tools capabilities",
  },
  {
    id: "library",
    kind: "command",
    label: "Library",
    hint: "Saved artifacts and outputs",
    icon: Library,
    to: "/library",
    keywords: "files documents artifacts",
  },
  {
    id: "approvals",
    kind: "command",
    label: "Approvals",
    hint: "Pending decisions",
    icon: ShieldCheck,
    to: "/approvals",
    keywords: "review approve",
  },
  {
    id: "memory",
    kind: "command",
    label: "Memory",
    hint: "Long-term notes Alfred remembers",
    icon: Brain,
    to: "/memory",
    keywords: "knowledge facts",
  },
  {
    id: "notes",
    kind: "command",
    label: "Notes",
    hint: "Your scratch notes",
    icon: NotebookPen,
    to: "/notes",
    keywords: "scratchpad",
  },
  {
    id: "settings",
    kind: "command",
    label: "Settings",
    hint: "Account, preferences, billing",
    icon: Settings2,
    to: "/settings",
    keywords: "preferences account features",
  },
];

function matchScore(item: PaletteItem, query: string): number {
  if (!query) return 1;
  const haystack = `${item.label} ${item.keywords ?? ""}`.toLowerCase();
  const needle = query.toLowerCase().trim();

  if (!needle) return 1;

  if (haystack.startsWith(needle)) return 3;

  if (haystack.includes(` ${needle}`)) return 2;

  if (haystack.includes(needle)) return 1;

  return 0;
}

export function SearchPalette({ onClose, recentThreads }: SearchPaletteProps) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Focus stays on the input; `aria-activedescendant` tells a screen reader the highlighted row.
  const baseId = useId();
  const listId = `${baseId}-listbox`;
  const optionId = (item: PaletteItem) => `${baseId}-opt-${item.id}`;

  useEffect(() => {
    const id = requestAnimationFrame(() => inputRef.current?.focus());

    return () => cancelAnimationFrame(id);
  }, []);

  const allItems = useMemo<ReadonlyArray<PaletteItem>>(() => {
    if (!recentThreads || recentThreads.length === 0) return COMMANDS;

    const threadItems: ThreadItem[] = recentThreads.map((t) => ({
      id: `thread-${t.id}`,
      kind: "thread",
      label: t.title,
      hint: t.when,
      icon: MessageSquare,
      threadId: t.id,
      keywords: `${t.title} ${t.when}`,
    }));

    return [...COMMANDS, ...threadItems];
  }, [recentThreads]);

  const results = useMemo(() => {
    const ranked: { item: PaletteItem; score: number }[] = [];

    for (const item of allItems) {
      const score = matchScore(item, query);

      if (score > 0) ranked.push({ item, score });
    }

    if (query.trim()) ranked.sort((a, b) => b.score - a.score);

    return ranked.map((r) => r.item);
  }, [allItems, query]);

  const grouped = useMemo(() => {
    const commands: CommandItem[] = [];
    const threads: ThreadItem[] = [];

    for (const item of results) {
      if (item.kind === "command") commands.push(item);
      else threads.push(item);
    }

    return { commands, threads };
  }, [results]);

  // Render order, so arrow keys follow what is on screen.
  const visualOrder = useMemo(() => [...grouped.commands, ...grouped.threads], [grouped]);

  const activeIndex = visualOrder.length === 0 ? 0 : Math.min(highlight, visualOrder.length - 1);
  const activeItem = visualOrder[activeIndex];
  const activeOptionId = activeItem ? optionId(activeItem) : undefined;

  // `block: "nearest"` does nothing when the row is already visible.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const invoke = (item: PaletteItem) => {
    onClose();

    if (item.kind === "thread") {
      void navigate({ to: "/chat/$threadId", params: { threadId: item.threadId } });
    } else {
      void navigate({ to: item.to });
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();

      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();

      if (visualOrder.length === 0) return;
      setHighlight((activeIndex + 1) % visualOrder.length);

      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();

      if (visualOrder.length === 0) return;
      setHighlight((activeIndex - 1 + visualOrder.length) % visualOrder.length);

      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      const item = visualOrder[activeIndex];

      if (item) invoke(item);
    }
  };

  return (
    <dialog
      open
      aria-label="Search palette"
      className={cn(
        // Remove the UA dialog box styles so the backdrop covers the viewport.
        "fixed inset-0 z-60 m-0 size-full max-h-none max-w-none",
        "border-0 bg-transparent p-0 text-inherit",
        "app-fade-in flex items-start justify-center pt-[12vh]",
      )}
    >
      <button
        type="button"
        aria-label="Close search"
        onClick={onClose}
        className="absolute inset-0 bg-app-background/55 backdrop-blur-[2px]"
      />

      <div
        className={cn(
          "relative mx-4 w-full max-w-[640px]",
          "rounded-surface bg-app-bg-1 ring-1 ring-app-bg-3/80",
          "shadow-[0_30px_80px_rgba(0,0,0,0.32)]",
          "overflow-hidden",
        )}
      >
        <div className="flex h-12 items-center gap-2.5 border-b border-app-bg-3/60 px-4">
          <Search size={16} strokeWidth={1.75} className="shrink-0 text-app-fg-2" aria-hidden />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setHighlight(0);
            }}
            onKeyDown={onKeyDown}
            placeholder="Search chats and actions…"
            className={cn(
              "min-w-0 flex-1 bg-transparent text-sm text-app-fg-4 placeholder:text-app-fg-2",
              "outline-none focus-visible:outline-none",
            )}
            aria-label="Search query"
            role="combobox"
            aria-expanded={visualOrder.length > 0}
            aria-controls={listId}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
          />
          <kbd
            className={cn(
              "inline-flex h-[18px] shrink-0 items-center justify-center rounded-control-sm px-1.5",
              "text-[10.5px] font-medium tabular-nums",
              "bg-app-bg-a2 font-sans text-app-fg-2",
            )}
          >
            ESC
          </kbd>
        </div>

        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Search results"
          className="max-h-[52vh] overflow-y-auto pb-2"
        >
          {visualOrder.length === 0 ? (
            <div className="px-4 py-12 text-center text-sm text-app-fg-2">No matches.</div>
          ) : (
            <>
              {grouped.commands.length ? (
                <Group label="Actions">
                  {grouped.commands.map((item, i) => (
                    <PaletteRow
                      key={item.id}
                      id={optionId(item)}
                      item={item}
                      active={i === activeIndex}
                      onMouseEnter={() => setHighlight(i)}
                      onClick={() => invoke(item)}
                    />
                  ))}
                </Group>
              ) : null}
              {grouped.threads.length ? (
                <Group label="Recent chats">
                  {grouped.threads.map((item, i) => {
                    const flatIndex = grouped.commands.length + i;

                    return (
                      <PaletteRow
                        key={item.id}
                        id={optionId(item)}
                        item={item}
                        active={flatIndex === activeIndex}
                        onMouseEnter={() => setHighlight(flatIndex)}
                        onClick={() => invoke(item)}
                      />
                    );
                  })}
                </Group>
              ) : null}
            </>
          )}
        </div>

        <div
          className={cn(
            "flex h-10 items-center justify-between gap-3 px-4",
            "border-t border-app-bg-3/60 bg-app-bg-1/60",
          )}
        >
          <div className="flex items-center gap-3 text-[11px] text-app-fg-2">
            <span className="inline-flex items-center gap-1.5">
              <FootKbd>↑</FootKbd>
              <FootKbd>↓</FootKbd>
              <span>Move</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <FootKbd>
                <CornerDownLeft size={9} />
              </FootKbd>
              <span>Select</span>
            </span>
          </div>
          <span className="text-[11px] text-app-fg-2">
            {visualOrder.length} result{visualOrder.length === 1 ? "" : "s"}
          </span>
        </div>
      </div>
    </dialog>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  const labelId = useId();

  return (
    <div role="group" aria-labelledby={labelId} className="pt-1">
      <div
        id={labelId}
        className="px-3 pt-2 pb-1 text-[10.5px] font-medium tracking-tight text-app-fg-2 uppercase"
      >
        {label}
      </div>
      <div className="space-y-0.5 px-1.5">{children}</div>
    </div>
  );
}

function PaletteRow({
  id,
  item,
  active,
  onMouseEnter,
  onClick,
}: {
  /** Referenced by the input's `aria-activedescendant`. */
  id: string;
  item: PaletteItem;
  active: boolean;
  onMouseEnter: () => void;
  onClick: () => void;
}) {
  const Icon = item.icon;

  return (
    <button
      type="button"
      id={id}
      role="option"
      aria-selected={active}
      onMouseEnter={onMouseEnter}
      onClick={onClick}
      className={cn(
        "group flex h-10 w-full items-center gap-3 rounded-control px-2.5",
        "transition-colors",
        "outline-none",
        active
          ? "sidebar-tile text-app-fg-4"
          : "text-app-fg-3 hover:bg-app-bg-a2 hover:text-app-fg-4 hover:shadow-[inset_0_1px_0_var(--app-sidebar-tile-highlight)]",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "inline-flex size-7 shrink-0 items-center justify-center rounded-control-sm",
          "bg-app-bg-2 text-app-fg-3",
          active && "bg-app-purple-1 text-app-purple-4",
        )}
      >
        <Icon size={14} strokeWidth={1.75} />
      </span>
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate text-sm font-medium text-app-fg-4">{item.label}</span>
        {item.hint ? (
          <span className="block truncate text-[11px] text-app-fg-2">{item.hint}</span>
        ) : null}
      </span>
      {active ? (
        <CornerDownLeft size={12} aria-hidden className="shrink-0 text-app-fg-2" />
      ) : item.kbd ? (
        <FootKbd>{item.kbd}</FootKbd>
      ) : null}
    </button>
  );
}

function FootKbd({ children }: { children: ReactNode }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-4 min-w-[16px] items-center justify-center rounded-control-xs px-1",
        "text-[10px] leading-none font-medium tabular-nums",
        "bg-app-bg-a2 font-sans text-app-fg-3",
      )}
    >
      {children}
    </kbd>
  );
}
