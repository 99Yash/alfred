import { Link } from "@tanstack/react-router";
import { AppCard, AppListRow } from "~/components/ui/v2";
import type { ResolvedIntegration } from "~/lib/integrations/use-integration-status";
import { cn } from "~/lib/utils";
import { ActionPill } from "./action-pill";
import { ProviderTile } from "./provider-tile";

export function ProviderRow({ provider, index }: { provider: ResolvedIntegration; index: number }) {
  const isSoon = provider.status === "soon";

  const content = (
    <AppListRow
      leading={
        <ProviderTile
          brand={provider.brand}
          connected={provider.status === "connected"}
          needsReauth={provider.health === "needs_reauth"}
        />
      }
      title={provider.name}
      description={provider.description}
      trailing={<ActionPill status={provider.status}>{provider.actionLabel}</ActionPill>}
    />
  );

  const cardClassName = cn(
    "app-card-in flex items-center px-3 py-2.5 text-sm",
    isSoon && "cursor-not-allowed opacity-60",
  );

  if (isSoon) {
    return (
      <AppCard
        padded={false}
        aria-disabled
        title="Design-only preview. No backend connection yet."
        className={cardClassName}
        style={{ animationDelay: `${240 + index * 40}ms` }}
      >
        {content}
      </AppCard>
    );
  }

  return (
    <Link
      to="/integrations/$slug"
      params={{ slug: provider.slug }}
      className={cn(
        cardClassName,
        "overflow-hidden rounded-surface bg-app-bg-1",
        "shadow-[var(--app-shadow-elevated)]",
        "app-press transition-shadow",
        "hover:shadow-[var(--app-shadow-elevated-hover)]",
        "outline-none focus-visible:ring-2 focus-visible:ring-app-purple-2 focus-visible:ring-offset-4 focus-visible:ring-offset-app-background",
      )}
      style={{ animationDelay: `${240 + index * 40}ms` }}
    >
      {content}
    </Link>
  );
}
