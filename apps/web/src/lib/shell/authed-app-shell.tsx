import { useMemo, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { SyncedChatThread } from "@alfred/sync";
import type { CatalogSlug } from "@alfred/contracts";
import { EventStreamBanner } from "~/components/event-stream-banner";
import { AppThemed } from "~/components/ui/v2/themed";
import { useEventBridge } from "~/lib/events/use-event-bridge";
import { useConnectionAttention } from "~/lib/integrations/connection-attention";
import { useResolvedIntegrations } from "~/lib/integrations/use-integration-status";
import { useArtifactStreamStore } from "~/lib/chat/use-artifact-stream";
import { useChatStreamStore } from "~/lib/chat/use-chat-stream";
import { pendingCardsByThread, useActionStagings } from "~/lib/replicache/use-action-stagings";
import { useChatThreads } from "~/lib/replicache/use-chat";
import { useThreadActions } from "~/lib/chat/use-thread-actions";
import { AppSidebar } from "~/lib/shell/app-sidebar";
import { CommandPalette } from "~/lib/shell/command-palette";
import { useTabAttention } from "~/lib/shell/tab-attention";
import type {
  RecentThread,
  ShellThreadViewModel,
  ThreadEntry,
} from "~/lib/shell/thread-view-model";
import { cn } from "~/lib/utils";

interface AuthedAppShellProps {
  mainContent: ReactNode;
  rightRailNode: ReactNode | null;
  paletteOpen: boolean;
  setPaletteOpen: Dispatch<SetStateAction<boolean>>;
  activeThread: string;
  sidebarOpen: boolean;
  setSidebarOpen: Dispatch<SetStateAction<boolean>>;
  sidebarMode: "inline" | "overlay";
  threadViewModel: ShellThreadViewModel | null;
}

export default function AuthedAppShell({
  mainContent,
  rightRailNode,
  paletteOpen,
  setPaletteOpen,
  activeThread,
  sidebarOpen,
  setSidebarOpen,
  sidebarMode,
  threadViewModel,
}: AuthedAppShellProps) {
  // Here, not in AppShell, so public routes do not load the event and sync code.
  useEventBridge();
  useChatStreamStore();
  useArtifactStreamStore();

  /* The synced rows are the pending approvals, the same list the Approvals page counts. */
  const approvalRows = useActionStagings().rows;
  const pendingApprovals = approvalRows.length;
  // A thread needs you exactly when it has a pending card, a write or a question (owner, 2026-12-11).
  const needsYou = useMemo(() => pendingCardsByThread(approvalRows), [approvalRows]);
  useTabAttention(pendingApprovals);

  const chatThreads = useChatThreads();

  const realThreads = useMemo(
    () => groupChatThreads(chatThreads, needsYou),
    [chatThreads, needsYou],
  );

  // Only while open: the palette lists every thread, and a date label for each costs.
  const realPaletteThreads = useMemo(
    () => (paletteOpen ? threadsForPalette(chatThreads, needsYou) : []),
    [paletteOpen, chatThreads, needsYou],
  );

  const sidebarThreads = threadViewModel?.groups ?? realThreads;
  const realApprovalsBadge = pendingApprovals > 0 ? String(pendingApprovals) : undefined;

  /* Preview routes show their own demo count. */
  const sidebarApprovalsBadge = threadViewModel
    ? threadViewModel.approvalsBadge
    : realApprovalsBadge;

  const attentionCount = useConnectionAttention().length;
  const integrationsBadge = attentionCount > 0 ? String(attentionCount) : undefined;

  // The same read and the same rule as the catalog row's badge, so the palette adds no fetch.
  const integrations = useResolvedIntegrations();

  const needsReauthSlugs = useMemo(() => {
    const slugs = new Set<CatalogSlug>();

    for (const integration of integrations) {
      if (integration.health === "needs_reauth") slugs.add(integration.slug);
    }

    return slugs;
  }, [integrations]);

  const paletteThreads = threadViewModel?.recent ?? realPaletteThreads;

  /* Not on preview routes: their rows are demo ids no mutator should touch. */
  const realThreadActions = useThreadActions(activeThread);
  const threadActions = threadViewModel ? undefined : realThreadActions;

  return (
    <AppThemed className="min-h-dvh bg-app-background-subtle">
      <div className="relative flex h-dvh w-full gap-1.5 overflow-hidden p-1.5">
        <AppSidebar
          onOpenSearch={() => setPaletteOpen(true)}
          activeThread={activeThread}
          threads={sidebarThreads}
          threadActions={threadActions}
          approvalsBadge={sidebarApprovalsBadge}
          integrationsBadge={integrationsBadge}
          open={sidebarOpen}
          mode={sidebarMode}
          onCollapse={() => setSidebarOpen(false)}
        />
        <main className="relative flex min-w-0 flex-1 gap-1.5">
          <div
            className={cn(
              "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
              "rounded-panel bg-app-bg-1",
              "shadow-[0_1px_2px_rgba(0,0,0,0.04),0_0_0_1px_rgba(0,0,0,0.04)]",
            )}
          >
            {/* Notices sit 8px under the header; only the cards take clicks. */}
            <div className="pointer-events-none absolute inset-x-0 top-16 z-20 flex flex-col items-center gap-2 px-3">
              <EventStreamBanner />
            </div>
            {mainContent}
          </div>
          {rightRailNode}
        </main>
      </div>

      {paletteOpen ? (
        <CommandPalette
          onClose={() => setPaletteOpen(false)}
          threads={paletteThreads}
          needsReauth={needsReauthSlugs}
        />
      ) : null}
    </AppThemed>
  );
}

/** Pinned, Today, Yesterday, Earlier, by last activity, else creation time. */
function groupChatThreads(
  threads: ReadonlyArray<SyncedChatThread>,
  needsYou: ReadonlyMap<string, number>,
) {
  const newEntries = (): ThreadEntry[] => [];

  const groups = {
    pinned: newEntries(),
    today: newEntries(),
    yesterday: newEntries(),
    earlier: newEntries(),
  };

  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const startOfYesterday = new Date(startOfToday);
  startOfYesterday.setDate(startOfYesterday.getDate() - 1);

  for (const thread of threads) {
    const entry: ThreadEntry = {
      id: thread.id,
      title: thread.title?.trim() || "New chat",
      pinned: thread.pinned,
      needsYou: needsYou.get(thread.id),
    };

    if (thread.pinned) {
      groups.pinned.push(entry);
      continue;
    }

    const when = thread.lastMessageAt ?? thread.createdAt;
    const ts = new Date(when).getTime();

    if (Number.isNaN(ts) || ts >= startOfToday.getTime()) groups.today.push(entry);
    else if (ts >= startOfYesterday.getTime()) groups.yesterday.push(entry);
    else groups.earlier.push(entry);
  }

  return groups;
}

const PALETTE_DATE = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** Every thread as a palette row. The input is already sorted newest first. */
function threadsForPalette(
  threads: ReadonlyArray<SyncedChatThread>,
  needsYou: ReadonlyMap<string, number>,
): RecentThread[] {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const startOfYesterday = new Date(startOfToday);
  startOfYesterday.setDate(startOfYesterday.getDate() - 1);

  return threads.map((thread) => {
    const ts = new Date(thread.lastMessageAt ?? thread.createdAt);

    const when =
      Number.isNaN(ts.getTime()) || ts >= startOfToday
        ? "Today"
        : ts >= startOfYesterday
          ? "Yesterday"
          : PALETTE_DATE.format(ts);

    return {
      id: thread.id,
      title: thread.title?.trim() || "New chat",
      when,
      needsYou: needsYou.get(thread.id),
    };
  });
}
