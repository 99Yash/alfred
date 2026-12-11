import * as Tooltip from "@radix-ui/react-tooltip";
import { RefreshCw } from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useArtifactStream } from "~/lib/chat/use-artifact-stream";
import { stopChatRun } from "~/lib/chat/turn-controls";
import { useQueueDispatch } from "~/lib/chat/use-queue-dispatch";
import { useChatStream } from "~/lib/chat/use-chat-stream";
import { useRunComplete } from "~/lib/chat/use-run-complete";
import { useSendMessage } from "~/lib/chat/use-send-message";
import { usePendingTurn } from "~/lib/chat/pending-turn";
import { useActionPolicy } from "~/lib/replicache/use-action-policy";
import { useActionStagings } from "~/lib/replicache/use-action-stagings";
import { useThreadActions } from "~/lib/chat/use-thread-actions";
import { DeleteThreadDialog } from "~/lib/chat/delete-thread-dialog";
import { useChatMessages } from "~/lib/replicache/use-chat";
import { useRightRail } from "~/lib/shell/app-shell";
import { toast } from "~/lib/toast";
import { McpServerScopeProvider } from "./mcp-server";
import { ChatApprovalDock, type ApprovalDockHandle } from "./approval-dock";
import type { ChatApprovalMode, SyncedChatThread } from "@alfred/sync";
import { ArtifactSidebar, type ArtifactEditSuggestion } from "./artifact-sidebar";
import { Composer } from "./composer/composer";
import { useModelTier } from "./composer/use-model-tier";
import { Conversation } from "./conversation";
import {
  buildFollowUpSuggestions,
  orderApprovalsByTool,
  shouldShowStream,
} from "./conversation-helpers";
import { EmptyHero } from "./empty-hero";
import { RightRail } from "./rail/right-rail";
import { SelectionQuote } from "./selection-quote";
import { useRailData } from "./rail/use-rail-data";
import { useRailMode } from "./rail/use-rail-mode";
import { TopBar } from "./top-bar";
import { pendingToolCallId, useArtifactPanel } from "./use-artifact-panel";

/** Chat scaffold for `/chat` and `/chat/$threadId`: top bar, feed or hero, composer, right rail. */
export interface ChatShellProps {
  threadId: string | undefined;
  /** The route's read. `null` while it loads, for a new chat, or when the thread is gone. */
  thread: SyncedChatThread | null;
  title: string;
}

export function ChatShell({ threadId, thread, title }: ChatShellProps) {
  const railMode = useRailMode();
  const [railOpen, setRailOpen] = useState(() => railMode === "inline");
  const railData = useRailData();

  // Reset the rail to the mode's default when the viewport crosses the breakpoint.
  const [prevMode, setPrevMode] = useState(railMode);

  if (prevMode !== railMode) {
    setPrevMode(railMode);
    setRailOpen(railMode === "inline");
  }

  useEffect(() => {
    if (railMode !== "overlay" || !railOpen) return;

    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRailOpen(false);
    };

    window.addEventListener("keydown", handler);

    return () => window.removeEventListener("keydown", handler);
  }, [railMode, railOpen]);

  const {
    messages,
    loading: messagesLoading,
    error: messagesError,
    retry: retryMessages,
  } = useChatMessages(threadId);

  const { stream, stopStream } = useChatStream(threadId);
  useRunComplete(stream);
  const showStream = shouldShowStream(messages, stream);
  const isStreaming = showStream && !stream.done;
  const activeRunId = showStream ? stream.runId : undefined;

  // Artifact sidebar (ADR-0075) shares the right slot with the Today rail and auto-opens the live run's newest artifact.
  // The live stream fills a body before the durable row syncs; resolve the open target's live body here.
  const artifactStream = useArtifactStream(threadId);
  const artifact = useArtifactPanel(threadId, activeRunId, artifactStream);

  const liveArtifact = useMemo(() => {
    if (!artifact.selectedId) return null;
    const pendingTcid = pendingToolCallId(artifact.selectedId);

    return pendingTcid
      ? artifactStream.byToolCallId(pendingTcid)
      : artifactStream.byArtifactId(artifact.selectedId);
  }, [artifact.selectedId, artifactStream]);

  // "Suggest an edit" prefills the composer (ADR-0075 Phase 4). The nonce lets a repeat re-apply.
  // Tagged with its thread so it does not leak into another thread's composer.
  const [editPrefill, setEditPrefill] = useState<
    (ArtifactEditSuggestion & { nonce: number; threadId: string | undefined }) | null
  >(null);

  const onSuggestArtifactEdit = useCallback(
    (suggestion: ArtifactEditSuggestion) => {
      setEditPrefill((prev) => ({
        ...suggestion,
        nonce: (prev?.nonce ?? 0) + 1,
        threadId,
      }));
    },
    [threadId],
  );

  // Memoized so each render does not push a new node into AppShell.
  // The rail stays mounted and collapses while an artifact is open. Both run the same curve,
  // so the slot width moves from one to the other with no jump.
  // Two element memos, not one: a single memo over both children would re-render the hidden
  // rail (weather video, inbox feed) on each artifact stream delta and each drag move.
  // An unchanged rail element skips the rail content.
  const railNode = useMemo(
    () => (
      <RightRail
        open={railOpen && !artifact.isOpen}
        mode={railMode}
        onClose={() => setRailOpen(false)}
        data={railData}
      />
    ),
    [railOpen, artifact.isOpen, railMode, railData],
  );

  const artifactNode = useMemo(
    () =>
      artifact.selectedId ? (
        // One key for every artifact, so a switch swaps the body and does not replay the slide.
        <ArtifactSidebar
          key="artifact-panel"
          artifactId={artifact.selectedId}
          artifact={artifact.selectedArtifact}
          liveStream={liveArtifact}
          mode={railMode}
          width={artifact.width}
          onWidthChange={artifact.setWidth}
          onClose={artifact.close}
          onSuggestEdit={onSuggestArtifactEdit}
        />
      ) : null,
    [
      artifact.selectedId,
      artifact.selectedArtifact,
      liveArtifact,
      railMode,
      artifact.width,
      artifact.setWidth,
      artifact.close,
      onSuggestArtifactEdit,
    ],
  );

  const slotNode = useMemo(
    () => (
      <>
        {railNode}
        <AnimatePresence initial={false}>{artifactNode}</AnimatePresence>
      </>
    ),
    [railNode, artifactNode],
  );

  useRightRail(slotNode);

  // Full autonomy picked before the thread exists. The first turn creates the thread with it.
  const [draftFullAutonomy, setDraftFullAutonomy] = useState(false);
  const send = useSendMessage({ fullAutonomyForNewThread: draftFullAutonomy });
  // Persisted Auto/Deep tier, sent with every turn.
  const [tier, setTier] = useModelTier();
  // Text quoted from a reply with "Ask Alfred". It rides on the next send as a blockquote.
  const [quote, setQuote] = useState<string | null>(null);
  const clearQuote = useCallback(() => setQuote(null), []);
  // Reset during render, so a quote does not ride into another thread's composer.
  const [prevThreadId, setPrevThreadId] = useState(threadId);

  if (prevThreadId !== threadId) {
    setPrevThreadId(threadId);
    setQuote(null);
    setDraftFullAutonomy(false);
  }

  const awaitingApproval = Boolean(showStream && stream.awaitingApproval);
  const { rows: approvalRows } = useActionStagings();

  const runApprovals = useMemo(
    () => (activeRunId ? approvalRows.filter((row) => row.staging.runId === activeRunId) : []),
    [approvalRows, activeRunId],
  );

  // Trail order, so the dock's pager and the feed marker agree on which card is first.
  const orderedApprovals = useMemo(
    () => orderApprovalsByTool(runApprovals, stream),
    [runApprovals, stream],
  );

  const hasPendingApproval = runApprovals.length > 0;
  const approvalPending = awaitingApproval || hasPendingApproval;
  const dockRef = useRef<ApprovalDockHandle | null>(null);
  // ⌘↵ in an empty composer: the docked card's primary action (approve, or send answers).
  const runDockPrimary = useCallback(() => dockRef.current?.runPrimary(), []);

  // Freeze the bubble and show Send this frame, then stop on the server.
  // The worker finalizes the partial reply through normal sync, so stop feels instant.
  // The server refuses to stop a run parked on an approval; the approval card ends that wait.
  const onStopGeneration = useCallback(() => {
    if (!activeRunId || approvalPending) return;
    stopStream();
    void stopChatRun(activeRunId).then((ok) => {
      if (!ok) toast.error("Couldn't stop the reply. Please try again.");
    });
  }, [activeRunId, approvalPending, stopStream]);

  // Steer (#490): stop the reply and send this next. A run parked on an approval cannot stop.
  const canSteer = isStreaming && !approvalPending;

  const queue = useQueueDispatch({
    threadId,
    tier,
    send,
    turn: { onScreen: showStream, streaming: isStreaming },
    canSteer,
    stopGeneration: onStopGeneration,
  });

  const hasConversation = messages.length > 0 || showStream;

  /* Same hook as the sidebar row menu: one write path, one optimistic patch.
   * Passing `threadId` arms the bounce to `/chat` after deleting the open thread. */
  const threadActions = useThreadActions(threadId);
  const pendingTurn = usePendingTurn(threadId);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const onRenameThread = useCallback(
    (next: string) => {
      if (threadId) threadActions?.rename(threadId, next);
    },
    [threadActions, threadId],
  );

  const onTogglePinThread = useCallback(() => {
    if (threadId) threadActions?.setPinned(threadId, !thread?.pinned);
  }, [threadActions, threadId, thread?.pinned]);

  // Review and Auto set the global `user_action_policies.defaultMode`; settings rules still win.
  // Full autonomy is this thread's flag, which the gate reads live on each call (ADR-0069).
  const actionPolicy = useActionPolicy();
  const { policy, setDefaultMode, loading: policyLoading } = actionPolicy;

  const fullAutonomy = threadId
    ? (thread?.fullAutonomy ?? pendingTurn?.newThreadFullAutonomy ?? false)
    : draftFullAutonomy;

  const approvalMode: ChatApprovalMode = fullAutonomy
    ? "full"
    : policy?.defaultMode === "autonomy"
      ? "auto"
      : "review";

  // The turn request creates the thread. Do not accept a change before that row is available.
  const approvalModePending = policyLoading || (Boolean(threadId) && !thread);

  const onApprovalModeChange = useCallback(
    (next: ChatApprovalMode) => {
      // After the subscription settles, the server mutator creates the row for a legacy user.
      if (approvalModePending) return;

      if (threadId) {
        void threadActions?.setApprovalMode(threadId, next).catch(() => {
          toast.error("Couldn't change the approval mode. Please try again.");
        });

        return;
      }

      setDraftFullAutonomy(next === "full");

      // Full autonomy leaves the global default alone, so other threads keep their mode.
      if (next !== "full") {
        void setDefaultMode(next === "auto" ? "autonomy" : "gated").catch(() => {
          toast.error("Couldn't change the approval mode. Please try again.");
        });
      }
    },
    [approvalModePending, setDefaultMode, threadActions, threadId],
  );

  const onDeleteThread = useCallback(() => {
    if (!threadId) return;
    threadActions?.remove(threadId);
    setDeleteOpen(false);
  }, [threadActions, threadId]);

  // One follow-up becomes composer ghost text (Tab accepts); two or more become chips.
  const followUps = useMemo(
    () => (showStream ? [] : buildFollowUpSuggestions(messages)),
    [messages, showStream],
  );

  const chipFollowUps = useMemo(() => (followUps.length >= 2 ? followUps : []), [followUps]);
  const lastMessageId = messages.length > 0 ? (messages[messages.length - 1]?.id ?? null) : null;
  // Per reply: hidden until the next assistant message.
  const [ghostDismissedFor, setGhostDismissedFor] = useState<string | null>(null);
  const ghostSuggestion = followUps.length === 1 ? followUps[0] : undefined;

  const ghostText =
    ghostSuggestion && ghostDismissedFor !== lastMessageId ? ghostSuggestion.text : undefined;

  const onGhostDone = useCallback(() => setGhostDismissedFor(lastMessageId), [lastMessageId]);

  // ArrowUp in the empty composer recalls these. A repeat of the prompt before it is one entry.
  const promptHistory = useMemo(
    () =>
      messages.reduce<string[]>((history, message) => {
        if (message.role === "user" && message.content.trim().length > 0) {
          if (history.at(-1) !== message.content) history.push(message.content);
        }

        return history;
      }, []),
    [messages],
  );

  // 600ms skip delay so a sweep across the usage strip does not re-arm the 300ms delay per cell.
  return (
    <Tooltip.Provider delayDuration={300} skipDelayDuration={600}>
      <McpServerScopeProvider>
        <div className="relative flex h-full min-w-0 flex-col">
          <TopBar
            title={title}
            threadId={threadId}
            pinned={thread?.pinned ?? false}
            railOpen={railOpen}
            onToggleRail={() => setRailOpen((v) => !v)}
            artifacts={artifact.artifacts}
            selectedArtifactId={artifact.selectedId}
            onOpenArtifact={artifact.open}
            onCloseArtifact={artifact.close}
            threadMessages={messages}
            onRename={onRenameThread}
            onTogglePin={onTogglePinThread}
            onDelete={() => setDeleteOpen(true)}
            tier={tier}
            onTierChange={setTier}
            approvalMode={approvalMode}
            approvalModePending={approvalModePending}
            onApprovalModeChange={onApprovalModeChange}
          />
          <DeleteThreadDialog
            target={deleteOpen ? { title } : null}
            onCancel={() => setDeleteOpen(false)}
            onConfirm={onDeleteThread}
          />
          {hasConversation ? (
            <>
              <Conversation
                messages={messages}
                stream={stream}
                onFollowUp={(text) => void queue.submit(text)}
                onRetry={queue.retry}
                followUps={chipFollowUps}
                onOpenArtifact={artifact.open}
                openArtifactId={artifact.selectedId}
                approvals={orderedApprovals}
                artifacts={artifact.artifacts}
                artifactStream={artifactStream}
              />
              <div className="shrink-0 px-4 pb-4">
                <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
                  <Composer
                    key={threadId ?? "new"}
                    threadId={threadId}
                    isStreaming={isStreaming}
                    // The dock shows only with the turn on screen, and then a send queues behind it.
                    disabled={approvalPending && !showStream}
                    onSend={queue.submit}
                    onSteer={queue.steer}
                    onStopGeneration={approvalPending ? undefined : queue.stopReply}
                    prefill={editPrefill}
                    ghostText={ghostText}
                    onGhostAccept={onGhostDone}
                    onGhostDismiss={onGhostDone}
                    approvalMode={approvalMode}
                    approvalModePending={approvalModePending}
                    onApprovalModeChange={onApprovalModeChange}
                    tier={tier}
                    onTierChange={setTier}
                    queued={queue.tray.items}
                    onRemoveQueued={queue.tray.remove}
                    // A run parked on an approval cannot stop, so "Send now" would only reorder.
                    onSendQueuedNow={approvalPending ? undefined : queue.tray.sendNow}
                    onUpdateQueued={queue.tray.update}
                    editingQueuedId={queue.tray.editingId}
                    onEditingQueuedChange={queue.tray.setEditingId}
                    steeringQueuedId={queue.tray.steeringId}
                    sendingQueuedId={queue.tray.sendingId}
                    queuePaused={queue.tray.paused}
                    onResumeQueue={queue.tray.resume}
                    quote={quote}
                    onClearQuote={clearQuote}
                    dock={
                      <ChatApprovalDock
                        ref={dockRef}
                        runId={showStream ? stream.runId : undefined}
                        approvals={orderedApprovals}
                        policy={actionPolicy}
                        threadId={threadId}
                      />
                    }
                    onApproveShortcut={hasPendingApproval ? runDockPrimary : undefined}
                    promptHistory={promptHistory}
                  />
                </div>
              </div>
              <SelectionQuote onQuote={setQuote} />
            </>
          ) : messagesLoading ? (
            <ConversationLoading />
          ) : messagesError ? (
            <ConversationLoadError message={messagesError} onRetry={retryMessages} />
          ) : (
            <EmptyHero
              threadId={threadId}
              isStreaming={isStreaming}
              onSend={queue.submit}
              approvalMode={approvalMode}
              approvalModePending={approvalModePending}
              onApprovalModeChange={onApprovalModeChange}
              tier={tier}
              onTierChange={setTier}
              queued={queue.tray.items}
              onRemoveQueued={queue.tray.remove}
              sendingQueuedId={queue.tray.sendingId}
            />
          )}
        </div>
      </McpServerScopeProvider>
    </Tooltip.Provider>
  );
}

function ConversationLoading() {
  return (
    <div
      className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-end gap-8 px-4 py-10"
      role="status"
      aria-label="Loading conversation"
    >
      <span className="sr-only">Loading conversation</span>
      <div className="ml-auto h-5 w-2/5 animate-pulse rounded-control-xs bg-app-bg-3 motion-reduce:animate-none" />
      <div className="space-y-3">
        <div className="h-4 w-4/5 animate-pulse rounded-control-xs bg-app-bg-3 motion-reduce:animate-none" />
        <div className="h-4 w-3/5 animate-pulse rounded-control-xs bg-app-bg-3 motion-reduce:animate-none" />
      </div>
      <div className="h-24 w-full animate-pulse rounded-control-sm bg-app-bg-2 motion-reduce:animate-none" />
    </div>
  );
}

function ConversationLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-1 items-center justify-center px-6">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <p className="text-sm text-app-fg-3">{message}</p>
        <button
          type="button"
          onClick={onRetry}
          className="app-press inline-flex h-9 items-center gap-2 rounded-control bg-app-bg-2 px-3 text-sm font-medium text-app-fg-4 transition-colors hover:bg-app-bg-a2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-purple-2"
        >
          <RefreshCw className="size-4" aria-hidden="true" />
          Try again
        </button>
      </div>
    </div>
  );
}
