import { useMemo } from "react";
import type { ChatConnectNudge } from "@alfred/contracts";
import { OAUTH_RETURN_TO_PARAM } from "@alfred/contracts/oauth-return";
import { ArrowRight } from "lucide-react";
import { Favicon } from "~/components/favicon";
import { API_URL } from "~/lib/eden";
import { openAuthorizationTab } from "~/lib/integrations/authorization-tab";
import { IntegrationGlyph } from "~/lib/integrations/integration-icons";
import { useMcpConnections } from "~/lib/integrations/mcp-connections";
import { useAuthorizationRefresh } from "~/lib/integrations/use-authorization-refresh";
import { useRepairCheck } from "~/lib/integrations/use-repair-check";
import { cn } from "~/lib/utils";
import {
  presentRepairGroups,
  repairGroups,
  type ConnectNudgeIcon,
  type ConnectNudgeRepair,
} from "./connect-nudges";

/**
 * Repair offer for a connection bounce (#378 item 3), under the reply. Nothing while the server
 * checks, or once the target is usable again. A failed check keeps each row and offers a new check.
 * Keep the queries in `NudgeRows`, below the empty-case return. Every bubble mounts this,
 * including on the signed-out `/c/$slug` page (ADR-0102).
 */
export function ConnectNudgeRows({ nudges }: { nudges: readonly ChatConnectNudge[] }) {
  if (nudges.length === 0) return null;

  return <NudgeRows nudges={nudges} />;
}

function NudgeRows({ nudges }: { nudges: readonly ChatConnectNudge[] }) {
  // The repair finishes in another tab; this tab asks again when it gets focus.
  useAuthorizationRefresh();
  const groups = useMemo(() => repairGroups(nudges), [nudges]);
  const items = useMemo(() => groups.map((group) => group.check), [groups]);
  const check = useRepairCheck(items);

  // Only for the label and the site of a user-added server.
  const namesConnection = items.some(
    (item) => item.action === "reconnect" && item.target.kind === "mcp_connection",
  );

  const { data: mcpConnections } = useMcpConnections({ enabled: namesConnection });

  const states = check.isError ? "failed" : check.data;

  const views = useMemo(
    () => presentRepairGroups(groups, states, mcpConnections),
    [groups, states, mcpConnections],
  );

  if (views.length === 0) return null;

  return (
    <>
      {views.map((view) => (
        <div
          key={view.key}
          className={cn(
            "app-fade-in flex w-fit max-w-full flex-wrap items-center gap-x-3 gap-y-1.5",
            "rounded-surface bg-app-bg-2 px-3 py-2",
          )}
        >
          <span className="flex min-w-0 items-center gap-2">
            <NudgeIcon icon={view.icon} />
            <p className="text-[13px] leading-snug text-app-fg-3">{view.line}</p>
          </span>
          <button
            type="button"
            aria-label={view.label}
            onClick={() => {
              openAuthorizationTab(repairUrl(view.repair));
            }}
            className={cn(
              "group/nudge inline-flex items-center gap-1 rounded-control-sm text-[13px] font-medium",
              "text-app-purple-4 outline-none",
              "focus-visible:ring-2 focus-visible:ring-app-purple-2 focus-visible:ring-offset-2 focus-visible:ring-offset-app-background",
            )}
          >
            {view.cta}
            <ArrowRight
              size={13}
              aria-hidden
              className="transition-transform duration-200 group-hover/nudge:translate-x-0.5 motion-reduce:transition-none"
            />
          </button>
          {view.unchecked ? (
            <button
              type="button"
              disabled={check.isFetching}
              onClick={() => {
                void check.refetch();
              }}
              className={cn(
                "rounded-control-sm text-[13px] text-app-fg-3 underline-offset-2 outline-none hover:underline",
                "focus-visible:ring-2 focus-visible:ring-app-purple-2 focus-visible:ring-offset-2 focus-visible:ring-offset-app-background",
                "disabled:opacity-60",
              )}
            >
              {check.isFetching ? "Checking…" : "Couldn't check. Check again"}
            </button>
          ) : null}
        </div>
      ))}
    </>
  );
}

function NudgeIcon({ icon }: { icon: ConnectNudgeIcon }) {
  return icon.kind === "brand" ? (
    <IntegrationGlyph brand={icon.brand} size={14} className="shrink-0 opacity-70" />
  ) : (
    <Favicon domain={icon.domain} size={14} className="shrink-0 opacity-70" />
  );
}

/**
 * The repair route with this chat as its return path (ADR-0138 amendment, decision 5). The
 * consent opens in its own tab. If the browser blocks the tab, this tab goes, and the callback
 * brings it back to the same thread.
 */
function repairUrl(repair: ConnectNudgeRepair): string {
  const params = new URLSearchParams(repair.query);
  params.set(OAUTH_RETURN_TO_PARAM, `${window.location.pathname}${window.location.search}`);

  return `${API_URL}${repair.path}?${params.toString()}`;
}
