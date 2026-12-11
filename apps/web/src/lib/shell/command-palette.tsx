import type { CatalogSlug } from "@alfred/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Command, useCommandState } from "cmdk";
import {
  Brain,
  ChevronLeft,
  ChevronRight,
  CornerDownLeft,
  Library,
  MessageSquare,
  MessagesSquare,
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
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { IntegrationIcon, type IntegrationBrand } from "~/lib/integrations/integration-icons";
import { INTEGRATION_PAGES } from "~/lib/integrations/integrations";
import { shortcutLabel, type ShortcutId } from "~/lib/shortcuts";
import { NeedsYouMark } from "~/lib/shell/needs-you-mark";
import type { RecentThread } from "~/lib/shell/thread-view-model";
import type { FileRoutesByTo } from "~/routeTree.gen";
import { cn } from "~/lib/utils";

/**
 * The ⌘K palette over commands, chats, and integration pages. Mounted only while open, so state
 * starts fresh. A submenu row opens a nested view; Escape, or Backspace in an empty query, goes
 * back one view, and Escape at the root closes.
 */

export interface CommandPaletteProps {
  onClose: () => void;
  /** Newest first. The first few show as "Recent chats"; "Search all chats" lists all. Empty hides both. */
  threads?: ReadonlyArray<RecentThread> | undefined;
  /** Integrations whose credential the server reports as `needs_reauth`. Each row gets the catalog's badge. */
  needsReauth?: ReadonlySet<CatalogSlug> | undefined;
}

/** A route with no path params, so `navigate({ to })` needs nothing more. */
type StaticRoutePath = Exclude<keyof FileRoutesByTo, `${string}$${string}`>;

type SubmenuView = "integrations" | "chats";

/** Each target names an existing page or view, so a row that goes nowhere does not compile. */
type PaletteTarget =
  | { kind: "route"; to: StaticRoutePath }
  | { kind: "thread"; threadId: string }
  | { kind: "integration"; slug: CatalogSlug }
  | { kind: "submenu"; view: SubmenuView };

type RowMark = { icon: LucideIcon } | { brand: IntegrationBrand; needsReauth: boolean };

interface PaletteItem {
  /** cmdk's selection value. Unique across every view. */
  id: string;
  label: string;
  hint?: string | undefined;
  mark: RowMark;
  /** Matched besides the label. */
  keywords?: string | undefined;
  /** Shown when the row is not selected. */
  shortcut?: ShortcutId | undefined;
  /** Pending approval cards in the row's thread. */
  needsYou?: number | undefined;
  target: PaletteTarget;
}

interface PaletteGroup {
  heading: string;
  items: ReadonlyArray<PaletteItem>;
}

const RECENT_THREAD_LIMIT = 12;

const NO_THREADS: ReadonlyArray<RecentThread> = [];

const NO_REAUTH: ReadonlySet<CatalogSlug> = new Set();

const COMMANDS: ReadonlyArray<PaletteItem> = [
  {
    id: "new-chat",
    label: "New chat",
    hint: "Start a fresh thread",
    mark: { icon: SquarePen },
    target: { kind: "route", to: "/chat" },
    keywords: "compose ask alfred",
    shortcut: "chat.new",
  },
  {
    id: "integrations",
    label: "Integrations",
    hint: "Connect or manage providers",
    mark: { icon: Plug },
    target: { kind: "route", to: "/integrations" },
    keywords: "gmail calendar slack github drive",
  },
  {
    id: "workflows",
    label: "Workflows",
    hint: "Scheduled and triggered runs",
    mark: { icon: Workflow },
    target: { kind: "route", to: "/workflows" },
    keywords: "automation cron triggers",
  },
  {
    id: "skills",
    label: "Skills",
    hint: "Tools Alfred can call",
    mark: { icon: Wrench },
    target: { kind: "route", to: "/skills" },
    keywords: "tools capabilities",
  },
  {
    id: "library",
    label: "Library",
    hint: "Saved artifacts and outputs",
    mark: { icon: Library },
    target: { kind: "route", to: "/library" },
    keywords: "files documents artifacts",
  },
  {
    id: "approvals",
    label: "Approvals",
    hint: "Pending decisions",
    mark: { icon: ShieldCheck },
    target: { kind: "route", to: "/approvals" },
    keywords: "review approve",
  },
  {
    id: "memory",
    label: "Memory",
    hint: "Long-term notes Alfred remembers",
    mark: { icon: Brain },
    target: { kind: "route", to: "/memory" },
    keywords: "knowledge facts",
  },
  {
    id: "notes",
    label: "Notes",
    hint: "Your scratch notes",
    mark: { icon: NotebookPen },
    target: { kind: "route", to: "/notes" },
    keywords: "scratchpad",
  },
  {
    id: "settings",
    label: "Settings",
    hint: "Account, preferences, billing",
    mark: { icon: Settings2 },
    target: { kind: "route", to: "/settings" },
    keywords: "preferences account features",
  },
];

const VIEW_COPY = {
  integrations: { title: "Integrations", placeholder: "Search integrations…" },
  chats: { title: "All chats", placeholder: "Search all chats…" },
} as const satisfies Record<SubmenuView, { title: string; placeholder: string }>;

const INTEGRATIONS_ROW: PaletteItem = {
  id: "view-integrations",
  label: "Open an integration",
  hint: "Each integration's own page",
  mark: { icon: Plug },
  target: { kind: "submenu", view: "integrations" },
  keywords: "integrations providers connections",
};

const CHATS_ROW: PaletteItem = {
  id: "view-chats",
  label: "Search all chats",
  hint: "Every thread, not only the recent ones",
  mark: { icon: MessagesSquare },
  target: { kind: "submenu", view: "chats" },
  keywords: "threads history conversations",
};

function integrationItems(needsReauth: ReadonlySet<CatalogSlug>): ReadonlyArray<PaletteItem> {
  return INTEGRATION_PAGES.map((page) => ({
    id: `integration-${page.slug}`,
    label: page.name,
    hint: page.description,
    mark: { brand: page.brand, needsReauth: needsReauth.has(page.slug) },
    target: { kind: "integration", slug: page.slug },
    keywords: `${page.slug} ${page.category}`,
  }));
}

function threadItem(thread: RecentThread): PaletteItem {
  return {
    id: `thread-${thread.id}`,
    label: thread.title,
    hint: thread.when,
    mark: { icon: MessageSquare },
    needsYou: thread.needsYou,
    target: { kind: "thread", threadId: thread.id },
    keywords: thread.when,
  };
}

function viewGroups(
  view: SubmenuView | null,
  threads: ReadonlyArray<RecentThread>,
  needsReauth: ReadonlySet<CatalogSlug>,
): ReadonlyArray<PaletteGroup> {
  if (view === "integrations") {
    return [{ heading: "Integrations", items: integrationItems(needsReauth) }];
  }

  if (view === "chats") return [{ heading: "All chats", items: threads.map(threadItem) }];

  if (threads.length === 0) {
    return [
      { heading: "Actions", items: COMMANDS },
      { heading: "Browse", items: [INTEGRATIONS_ROW] },
    ];
  }

  return [
    { heading: "Actions", items: COMMANDS },
    { heading: "Browse", items: [INTEGRATIONS_ROW, CHATS_ROW] },
    { heading: "Recent chats", items: threads.slice(0, RECENT_THREAD_LIMIT).map(threadItem) },
  ];
}

function matchScore(item: PaletteItem, query: string): number {
  const needle = query.toLowerCase().trim();

  if (!needle) return 1;

  const haystack = `${item.label} ${item.keywords ?? ""}`.toLowerCase();

  if (haystack.startsWith(needle)) return 3;

  if (haystack.includes(` ${needle}`)) return 2;

  if (haystack.includes(needle)) return 1;

  return 0;
}

/** Each group keeps its rows that match, best match first. A group with none is dropped. */
function filterGroups(
  groups: ReadonlyArray<PaletteGroup>,
  query: string,
): ReadonlyArray<PaletteGroup> {
  const filtered: PaletteGroup[] = [];

  for (const group of groups) {
    const ranked: { item: PaletteItem; score: number }[] = [];

    for (const item of group.items) {
      const score = matchScore(item, query);

      if (score > 0) ranked.push({ item, score });
    }

    if (query.trim()) ranked.sort((a, b) => b.score - a.score);

    if (ranked.length > 0)
      filtered.push({ heading: group.heading, items: ranked.map((r) => r.item) });
  }

  return filtered;
}

export function CommandPalette({
  onClose,
  threads = NO_THREADS,
  needsReauth = NO_REAUTH,
}: CommandPaletteProps) {
  const navigate = useNavigate();
  const [stack, setStack] = useState<ReadonlyArray<SubmenuView>>([]);
  const [query, setQuery] = useState("");
  // Controlled so a view change selects the first row again: cmdk selects it for "".
  const [selected, setSelected] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  const view = stack.at(-1) ?? null;

  useEffect(() => {
    const id = requestAnimationFrame(() => inputRef.current?.focus());

    return () => cancelAnimationFrame(id);
  }, []);

  const groups = useMemo(
    () => filterGroups(viewGroups(view, threads, needsReauth), query),
    [view, threads, needsReauth, query],
  );

  const resultCount = groups.reduce((n, g) => n + g.items.length, 0);

  // A click on a row or on the back chip takes focus from the input, so give it back.
  const pushView = (next: SubmenuView) => {
    setStack((s) => [...s, next]);
    setQuery("");
    setSelected("");
    inputRef.current?.focus();
  };

  const popView = () => {
    setStack((s) => s.slice(0, -1));
    setQuery("");
    setSelected("");
    inputRef.current?.focus();
  };

  const invoke = (item: PaletteItem) => {
    const { target } = item;

    if (target.kind === "submenu") {
      pushView(target.view);

      return;
    }

    onClose();

    if (target.kind === "thread") {
      void navigate({ to: "/chat/$threadId", params: { threadId: target.threadId } });
    } else if (target.kind === "integration") {
      void navigate({ to: "/integrations/$slug", params: { slug: target.slug } });
    } else {
      void navigate({ to: target.to });
    }
  };

  // cmdk runs this first and skips its own keys when it is prevented.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;

    if (e.key === "Escape") {
      e.preventDefault();

      if (view) popView();
      else onClose();

      return;
    }

    if (e.key === "Backspace" && view && query === "" && !e.repeat) {
      e.preventDefault();
      popView();
    }
  };

  const copy = view ? VIEW_COPY[view] : null;

  return (
    <dialog
      open
      aria-label="Command palette"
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

      <Command
        label={copy ? `Search ${copy.title.toLowerCase()}` : "Search chats and actions"}
        shouldFilter={false}
        loop
        vimBindings={false}
        value={selected}
        onValueChange={setSelected}
        onKeyDown={onKeyDown}
        className={cn(
          "relative mx-4 w-full max-w-[640px] outline-none",
          "rounded-surface bg-app-bg-1 ring-1 ring-app-bg-3/80",
          "shadow-[0_30px_80px_rgba(0,0,0,0.32)]",
          "overflow-hidden",
        )}
      >
        <div className="flex h-12 items-center gap-2.5 border-b border-app-bg-3/60 px-4">
          {copy ? (
            <button
              type="button"
              onClick={popView}
              aria-label={`Back from ${copy.title}`}
              className={cn(
                "app-press app-focus inline-flex h-6 shrink-0 items-center gap-0.5 rounded-control-sm pr-2 pl-1",
                "bg-app-bg-a2 text-xs font-medium text-app-fg-3 hover:text-app-fg-4",
              )}
            >
              <ChevronLeft size={13} strokeWidth={2} aria-hidden />
              {copy.title}
            </button>
          ) : (
            <Search size={16} strokeWidth={1.75} className="shrink-0 text-app-fg-2" aria-hidden />
          )}
          <Command.Input
            ref={inputRef}
            value={query}
            onValueChange={setQuery}
            placeholder={copy ? copy.placeholder : "Search chats and actions…"}
            className={cn(
              "min-w-0 flex-1 bg-transparent text-sm text-app-fg-4 placeholder:text-app-fg-2",
              "outline-none focus-visible:outline-none",
            )}
          />
          <FootKbd className="h-[18px] px-1.5 text-[10.5px] text-app-fg-2">ESC</FootKbd>
        </div>

        <Command.List
          label={copy ? copy.title : "Search results"}
          className="max-h-[52vh] scroll-py-2 overflow-y-auto pb-2"
        >
          <Command.Empty className="px-4 py-12 text-center text-sm text-app-fg-2">
            No matches.
          </Command.Empty>
          {groups.map((group) => (
            <Command.Group
              key={group.heading}
              heading={group.heading}
              className={cn(
                "pt-1",
                "**:[[cmdk-group-heading]]:px-3 **:[[cmdk-group-heading]]:pt-2 **:[[cmdk-group-heading]]:pb-1",
                "**:[[cmdk-group-heading]]:text-[10.5px] **:[[cmdk-group-heading]]:font-medium",
                "**:[[cmdk-group-heading]]:tracking-tight **:[[cmdk-group-heading]]:text-app-fg-2 **:[[cmdk-group-heading]]:uppercase",
                "**:[[cmdk-group-items]]:space-y-0.5 **:[[cmdk-group-items]]:px-1.5",
              )}
            >
              {group.items.map((item) => (
                <PaletteRow key={item.id} item={item} onSelect={() => invoke(item)} />
              ))}
            </Command.Group>
          ))}
        </Command.List>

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
            {view ? (
              <span className="inline-flex items-center gap-1.5">
                <FootKbd>⌫</FootKbd>
                <span>Back</span>
              </span>
            ) : null}
          </div>
          <span className="text-[11px] text-app-fg-2">
            {resultCount} result{resultCount === 1 ? "" : "s"}
          </span>
        </div>
      </Command>
    </dialog>
  );
}

function PaletteRow({ item, onSelect }: { item: PaletteItem; onSelect: () => void }) {
  const submenu = item.target.kind === "submenu";
  // `.sidebar-tile` is a component class, so a `data-[selected=true]:` variant cannot apply it.
  const active = useCommandState((state) => state.value === item.id);

  return (
    <Command.Item
      value={item.id}
      onSelect={onSelect}
      className={cn(
        "flex h-10 w-full cursor-pointer items-center gap-3 rounded-control px-2.5 select-none",
        "transition-colors",
        active ? "sidebar-tile text-app-fg-4" : "text-app-fg-3",
      )}
    >
      <RowLeading mark={item.mark} active={active} />
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate text-sm font-medium text-app-fg-4">{item.label}</span>
        {item.hint ? (
          <span className="block truncate text-[11px] text-app-fg-2">{item.hint}</span>
        ) : null}
      </span>
      <NeedsYouMark count={item.needsYou ?? 0} />
      {submenu ? (
        <ChevronRight size={14} aria-hidden className="shrink-0 text-app-fg-2" />
      ) : active ? (
        <CornerDownLeft size={12} aria-hidden className="shrink-0 text-app-fg-2" />
      ) : item.shortcut ? (
        <FootKbd>{shortcutLabel(item.shortcut)}</FootKbd>
      ) : null}
    </Command.Item>
  );
}

function RowLeading({ mark, active }: { mark: RowMark; active: boolean }) {
  if ("brand" in mark) {
    return <IntegrationIcon brand={mark.brand} needsReauth={mark.needsReauth} size="sm" />;
  }

  const Icon = mark.icon;

  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-control-sm",
        active ? "bg-app-purple-1 text-app-purple-4" : "bg-app-bg-2 text-app-fg-3",
      )}
    >
      <Icon size={14} strokeWidth={1.75} />
    </span>
  );
}

function FootKbd({ children, className }: { children: ReactNode; className?: string | undefined }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-control-xs px-1",
        "text-[10px] leading-none font-medium tabular-nums",
        "bg-app-bg-a2 font-sans text-app-fg-3",
        className,
      )}
    >
      {children}
    </kbd>
  );
}
