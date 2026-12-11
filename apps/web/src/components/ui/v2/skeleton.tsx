import type { HTMLAttributes } from "react";
import { cn } from "~/lib/utils";

/**
 * A placeholder bar for content that is not loaded yet. The caller gives the size and the radius;
 * the fill is `bg-app-bg-2` unless the caller overrides it. The pulse is stepped (`.app-skeleton`
 * in index.css) and holds still under reduced motion. The bar is empty, so the parent region says
 * that it is loading.
 */
export function AppSkeleton({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("app-skeleton bg-app-bg-2", className)} {...rest} />;
}
