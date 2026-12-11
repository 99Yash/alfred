/** Empty state: a small ringed icon, a title, a caption, and an optional action. */

import type { HTMLAttributes, ReactNode, Ref } from "react";
import { cn } from "~/lib/utils";

interface AppEmptyProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  /** A lucide icon at 18px. The ring and tile come from the primitive. */
  icon?: ReactNode | undefined;
  title?: ReactNode | undefined;
  description?: ReactNode | undefined;
  /** A button under the caption, such as "Retry" or "Clear filters". */
  action?: ReactNode | undefined;
  /**
   * `default` centers the block for a page or a card. `sm` is a start-aligned caption for an
   * empty list inside a feed or the rail.
   */
  size?: "default" | "sm" | undefined;
  ref?: Ref<HTMLDivElement> | undefined;
}

export function AppEmpty({
  icon,
  title,
  description,
  action,
  size = "default",
  className,
  ref,
  ...rest
}: AppEmptyProps) {
  const compact = size === "sm";

  return (
    <div
      ref={ref}
      className={cn(
        "flex flex-col",
        compact
          ? "items-start gap-1 px-2 py-3 text-left"
          : "items-center justify-center gap-2 px-6 py-12 text-center",
        className,
      )}
      {...rest}
    >
      {icon ? (
        <span
          aria-hidden
          className={cn(
            "grid size-10 place-items-center rounded-control bg-app-bg-2 text-app-fg-3",
            "ring-1 ring-app-fg-a1/25 ring-inset",
            compact && "mb-1 size-8",
          )}
        >
          {icon}
        </span>
      ) : null}
      {title ? <p className="text-sm font-medium text-app-fg-4">{title}</p> : null}
      {description ? (
        <p
          className={cn(
            "max-w-[28rem] leading-5",
            // The rail can sit over media (`.app-media`), so the compact caption uses alpha ink.
            compact ? "text-[12px] text-app-fg-a3" : "text-xs text-app-fg-3",
          )}
        >
          {description}
        </p>
      ) : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
