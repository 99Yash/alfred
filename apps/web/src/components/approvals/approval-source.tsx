import type { SyncedActionStaging } from "@alfred/sync";
import { Link } from "@tanstack/react-router";
import { MessageSquare, Workflow } from "lucide-react";
import { useChatThread } from "~/lib/replicache/use-chat";
import { cn } from "~/lib/utils";

const SOURCE_LINK_CLASS = cn(
  "inline-flex items-center gap-1 rounded-control-xs font-medium transition-colors hover:text-app-fg-4",
  "app-focus",
);

/**
 * Where a card came from. A chat run (a chat turn, or a sub-agent of a chat) has a `threadId` and
 * no workflows row, so its slug is internal: the link goes to the thread and shows its title.
 */
export function ApprovalSource({
  staging,
}: {
  staging: Pick<SyncedActionStaging, "threadId" | "workflowSlug" | "workflowName">;
}) {
  const { threadId } = staging;

  if (threadId === null) {
    return (
      <Link
        to="/workflows/$workflow"
        params={{ workflow: staging.workflowSlug }}
        className={SOURCE_LINK_CLASS}
      >
        <Workflow size={12} />
        {staging.workflowName}
      </Link>
    );
  }

  return <ChatSource threadId={threadId} />;
}

function ChatSource({ threadId }: { threadId: string }) {
  const { thread } = useChatThread(threadId);
  // The owner's word for a thread with no title (2026-12-11).
  const title = thread?.title?.trim() || "Chat";

  return (
    <Link to="/chat/$threadId" params={{ threadId }} className={SOURCE_LINK_CLASS}>
      <MessageSquare size={12} className="shrink-0" />
      <span className="max-w-[24ch] truncate">{title}</span>
    </Link>
  );
}
