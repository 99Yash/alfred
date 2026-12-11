import { StatusDot } from "~/components/ui/status-dot";

/**
 * The mark of a thread that has a pending approval card: a write to approve or a question to
 * answer. It shows without hover. A count shows when more than one card waits.
 */
export function NeedsYouMark({ count }: { count: number }) {
  if (count < 1) return null;
  const label = count === 1 ? "Needs you" : `Needs you: ${count} cards`;

  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-app-amber-4 tabular-nums"
    >
      <StatusDot tone="amber" size="sm" />
      {count > 1 ? <span aria-hidden>{count}</span> : null}
    </span>
  );
}
