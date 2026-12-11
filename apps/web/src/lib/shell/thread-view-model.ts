export type ThreadGroup = "pinned" | "today" | "yesterday" | "earlier";

export interface ThreadEntry {
  id: string;
  title: string;
  pinned?: boolean | undefined;
  unread?: boolean | undefined;
  /** Pending approval cards in the thread. One or more: the thread needs you. */
  needsYou?: number | undefined;
}

export interface RecentThread {
  id: string;
  title: string;
  when: string;
  /** Pending approval cards in the thread, as on `ThreadEntry`. */
  needsYou?: number | undefined;
}

export interface ShellThreadViewModel {
  groups: Record<ThreadGroup, ThreadEntry[]>;
  recent: ReadonlyArray<RecentThread>;
  approvalsBadge?: string | undefined;
}
