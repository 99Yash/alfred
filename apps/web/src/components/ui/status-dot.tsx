/** Small glowing presence/health dot. */

import * as Tooltip from "@radix-ui/react-tooltip";
import type { HTMLAttributes } from "react";
import { Tip } from "~/routes/-chat/tip";
import { cn } from "~/lib/utils";

/** The app hues that carry a state: green settled, purple at work, amber waiting, red failed. */
export type StatusDotTone = "green" | "purple" | "amber" | "red" | "muted";

type StatusDotSize = "sm" | "md";

interface StatusDotProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  tone?: StatusDotTone | undefined;
  size?: StatusDotSize | undefined;
  /** The state is changing: a ring pings out of the dot. Reduced motion keeps a still halo. */
  ping?: boolean | undefined;
  /**
   * The state in words. Without it the dot is decoration, so put it next to text that says the
   * same thing. With it the dot is an image with this name.
   */
  label?: string | undefined;
  /**
   * Show `label` in a tooltip. The dot becomes a focusable button, so do not put it inside a
   * link or another button.
   */
  tooltip?: boolean | undefined;
}

/** The text color: the dot fills with `currentColor`, so the ping and the glow follow it. */
const TONE = {
  green: "text-app-green-4",
  purple: "text-app-purple-4",
  amber: "text-app-amber-4",
  red: "text-app-red-4",
  muted: "text-app-fg-2",
} satisfies Record<StatusDotTone, string>;

const SIZE = {
  sm: "size-1.5",
  md: "size-2.5",
} satisfies Record<StatusDotSize, string>;

export function StatusDot({
  tone = "green",
  size = "md",
  ping = false,
  label,
  tooltip = false,
  className,
  ...rest
}: StatusDotProps) {
  const dot = (
    <>
      {ping ? <span className="app-status-ping absolute inset-0 rounded-full bg-current" /> : null}
      <span
        className={cn(
          "relative block size-full rounded-full bg-current",
          "shadow-[0_0_6px_color-mix(in_srgb,currentColor_55%,transparent)]",
        )}
      />
    </>
  );

  const frame = cn("relative inline-block shrink-0", TONE[tone], SIZE[size], className);

  if (label === undefined) {
    return (
      <span aria-hidden className={frame} {...rest}>
        {dot}
      </span>
    );
  }

  if (!tooltip) {
    return (
      <span role="img" aria-label={label} className={frame} {...rest}>
        {dot}
      </span>
    );
  }

  // The hit area is larger than the dot, so the button pads it and keeps the dot centered.
  return (
    <Tooltip.Provider delayDuration={200}>
      <Tip label={label}>
        <button
          type="button"
          aria-label={label}
          className="app-focus inline-grid size-4 shrink-0 cursor-help place-items-center rounded-full"
        >
          <span className={frame} {...rest}>
            {dot}
          </span>
        </button>
      </Tip>
    </Tooltip.Provider>
  );
}
