import { useState } from "react";
import type { StateDisplay, StateTone } from "~/lib/run-status";
import { cn } from "~/lib/utils";

const TONE_TEXT = {
  green: "text-app-green-4",
  purple: "text-app-purple-4",
  amber: "text-app-amber-4",
  red: "text-app-red-4",
  muted: "text-app-fg-2",
} satisfies Record<StateTone, string>;

/**
 * The mark of one run or write state, from `RUN_STATUS_DISPLAY` or `EFFECT_OUTCOME_DISPLAY`.
 * Decoration: the caller shows `display.label` next to it. `tinted` paints the tone; leave it off
 * inside a surface that already sets the color, such as `WorkflowIcon` or a pill.
 */
export function StateMark({
  display,
  size = 16,
  tinted = false,
  className,
}: {
  display: StateDisplay;
  size?: number | undefined;
  tinted?: boolean | undefined;
  className?: string | undefined;
}) {
  // A row that mounts settled shows its check at rest. Only a state that arrives while the row is
  // on screen pops in, so a page load does not pop every finished run.
  const [mountedWith] = useState(display);
  const pop = display.motion === "settle" && display !== mountedWith;
  const Icon = display.icon;

  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-grid shrink-0 place-items-center",
        tinted && TONE_TEXT[display.tone],
        className,
      )}
    >
      {display.motion === "live" ? (
        <span className="app-status-ping absolute inset-0 rounded-full bg-current" />
      ) : null}
      <Icon size={size} className={cn("relative", pop && "animate-check-pop")} />
    </span>
  );
}
