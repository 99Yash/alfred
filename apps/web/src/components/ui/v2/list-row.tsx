/** A list row: leading icon or avatar, a one-line title, a one-line description, a trailing action. */

import type { HTMLAttributes, ReactNode, Ref } from "react";
import { cn } from "~/lib/utils";

interface AppListRowProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  /** An avatar, a brand coin, or an icon tile. It does not shrink. */
  leading?: ReactNode | undefined;
  title: ReactNode;
  description?: ReactNode | undefined;
  /** A pill, a switch, or a menu trigger. It does not shrink. */
  trailing?: ReactNode | undefined;
  ref?: Ref<HTMLDivElement> | undefined;
}

/**
 * Only the layout. The caller gives the surface: put the row in an `AppCard`, a `Link`, or a
 * divided list, so the row keeps one look wherever the click target is.
 */
export function AppListRow({
  leading,
  title,
  description,
  trailing,
  className,
  ref,
  ...rest
}: AppListRowProps) {
  return (
    <div ref={ref} className={cn("flex w-full min-w-0 items-center gap-3", className)} {...rest}>
      {leading ? <div className="flex shrink-0 items-center">{leading}</div> : null}
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-app-fg-4">{title}</p>
        {description ? <p className="truncate text-xs text-app-fg-3">{description}</p> : null}
      </div>
      {trailing ? <div className="flex shrink-0 items-center">{trailing}</div> : null}
    </div>
  );
}
