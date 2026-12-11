import type { ReactNode } from "react";
import { StatusDot } from "~/components/ui/status-dot";
import { AppCard } from "~/components/ui/v2";
import {
  AttentionBadge,
  IntegrationIcon,
  type IntegrationBrand,
} from "~/lib/integrations/integration-icons";
import { cn } from "~/lib/utils";
import type { McpStatusDot } from "./mcp-server-status";

/**
 * Brand artwork goes in bare; a lucide glyph gets a frame. The caller names
 * the kind, so an unframed glyph cannot be expressed.
 */
export type McpTileIcon =
  | { readonly brand: IntegrationBrand; readonly connected: boolean }
  | { readonly glyph: ReactNode };

/** One MCP grid tile. Not `ConnectionCard`: the last tile is "add a server". */
export function McpTile({
  icon,
  label,
  subtitle,
  warning = false,
  statusDot = null,
  children,
}: {
  icon: McpTileIcon;
  label: string;
  subtitle: ReactNode;
  warning?: boolean;
  /** The subtitle says the status in words, so the dot is decoration. A warning hides it. */
  statusDot?: McpStatusDot | null;
  children: ReactNode;
}) {
  return (
    <AppCard padded={false} className="flex items-center gap-3 px-3 py-2.5">
      {/* The icon keeps its identity; a fault adds a badge where "Connected" puts its check. */}
      <span className="relative shrink-0">
        {"brand" in icon ? (
          <IntegrationIcon
            brand={icon.brand}
            connected={icon.connected}
            className="size-9 rounded-full"
          />
        ) : (
          <span
            className="grid size-9 place-items-center rounded-control bg-app-bg-2 text-app-fg-3 ring-1 ring-app-bg-3"
            aria-hidden
          >
            {icon.glyph}
          </span>
        )}
        {warning ? <AttentionBadge className="-right-0.5 -bottom-0.5 size-4 text-[10px]" /> : null}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-app-fg-4">{label}</p>
        <div
          className={cn(
            "flex min-w-0 items-center gap-1.5 text-xs",
            warning ? "text-app-amber-4" : "text-app-fg-3",
          )}
        >
          {statusDot && !warning ? (
            <StatusDot tone={statusDot.tone} ping={statusDot.ping} size="sm" />
          ) : null}
          <div className={cn("min-w-0", !warning && "truncate")}>{subtitle}</div>
        </div>
      </div>
      {children}
    </AppCard>
  );
}
