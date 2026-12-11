import {
  credentialProviderOf,
  isGoogleSlug,
  isLiveProviderSlug,
  type ConnectedAccount,
  type CredentialProvider,
  type GoogleAccountRepair,
} from "@alfred/contracts";
import { useState } from "react";
import { AppButton, AppCard } from "~/components/ui/v2";
import { openAuthorizationTab } from "~/lib/integrations/authorization-tab";
import { googleAccountRepairRoute, repairUrl } from "~/lib/integrations/repair-route";
import {
  useDisconnectIntegration,
  useGoogleAccountRepairs,
} from "~/lib/integrations/use-integration-status";
import type { IntegrationPage } from "~/lib/integrations/integrations";
import { useRelativeTime } from "~/components/relative-time";
import { formatDateTime } from "~/lib/date-format";
import { toast } from "~/lib/toast";
import { ColumnLabel } from "./column-label";
import { SectionHeading } from "./section-heading";

interface ResolvedIntegrationLike extends IntegrationPage {
  connectedAccounts?: ReadonlyArray<ConnectedAccount> | undefined;
}

export function ConnectedAccounts({
  provider,
  connected,
}: {
  provider: ResolvedIntegrationLike;
  connected: boolean;
}) {
  const accounts = provider.connectedAccounts ?? [];
  const googleRepairs = useGoogleAccountRepairs();

  // A planned provider has no credentials to disconnect.
  const credentialProvider = isLiveProviderSlug(provider.slug)
    ? credentialProviderOf(provider.slug)
    : undefined;

  // The Google accounts that cannot serve this product: a failed sign-in or a missing
  // permission. Here the owner can repair or remove each one (ADR-0100 amendment 2026-12-08).
  const slug = provider.slug;

  const affected = isGoogleSlug(slug)
    ? googleRepairs.filter((repair) => repair.integrations.includes(slug))
    : [];

  const listed = connected ? accounts : [];

  return (
    <section className="app-card-in space-y-3" style={{ animationDelay: "120ms" }}>
      <SectionHeading>Connected</SectionHeading>

      <AppCard padded={false} className="overflow-hidden">
        <div className="grid grid-cols-3 gap-4 border-b border-app-bg-3/60 px-4 pt-3 pb-2">
          <ColumnLabel>Account</ColumnLabel>
          <ColumnLabel>Date</ColumnLabel>
          <ColumnLabel>Status</ColumnLabel>
        </div>

        {listed.map((acct) => (
          <div key={acct.id} className="grid grid-cols-3 items-center gap-4 px-4 py-3">
            <p className="min-w-0 truncate text-sm font-medium text-app-fg-4">
              {acct.accountLabel}
            </p>
            <p className="text-sm text-app-fg-3 tabular-nums">
              {formatConnectedDate(acct.connectedAt)}
            </p>
            <div className="flex items-center justify-between gap-2">
              <AccountStatus account={acct} />
              {credentialProvider ? (
                <DisconnectControl
                  provider={credentialProvider}
                  account={{ id: acct.id, accountLabel: acct.accountLabel }}
                  isGoogle={credentialProvider === "google"}
                />
              ) : null}
            </div>
          </div>
        ))}

        {affected.map((repair) => (
          <AffectedGoogleAccount key={repair.credentialId} repair={repair} />
        ))}

        {listed.length === 0 && affected.length === 0 ? (
          <div className="p-4 text-[12.5px] text-app-fg-2">No account connected yet.</div>
        ) : null}
      </AppCard>
    </section>
  );
}

/**
 * Amber: Gmail push has stopped and the five-minute poll sweep carries new mail.
 * Only Gmail has this field; other slugs get the green dot.
 */
function AccountStatus({ account }: { account: ConnectedAccount }) {
  // The wrapper's `title` already gives the full date, so this label needs no tooltip.
  const sinceLabel = useRelativeTime(account.pushStale?.since ?? "", { invalid: "empty" });

  if (account.pushStale) {
    const { since, baseline } = account.pushStale;

    const detail =
      baseline === "push-received"
        ? `Last Gmail push received ${formatDateTime(since)}.`
        : `No Gmail push received. Watch installed ${formatDateTime(since)}.`;

    return (
      <span
        className="inline-flex items-center gap-1.5 text-sm text-app-fg-3"
        title={`${detail} The fallback sweep checks for new mail every five minutes.`}
      >
        <span className="size-1.5 rounded-full bg-app-amber-4" aria-hidden />
        Push stale · {baseline === "watch-installed" ? "Watch installed " : "Last push "}
        {sinceLabel}
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 text-sm text-app-fg-3">
      <span className="size-1.5 rounded-full bg-app-green-4" aria-hidden />
      Active
    </span>
  );
}

/**
 * A Google account that cannot serve this product. Reconnect opens the consent on that account.
 * Disconnect removes it, also when the owner can no longer sign in to it.
 */
function AffectedGoogleAccount({ repair }: { repair: GoogleAccountRepair }) {
  const { target, credentialId, reason } = repair;

  return (
    <div className="grid grid-cols-3 items-center gap-4 px-4 py-3">
      <p className="min-w-0 truncate text-sm font-medium text-app-fg-4">{target.address}</p>
      <AppButton
        variant="ghost"
        size="sm"
        className="justify-self-start"
        aria-label={`Reconnect Google for ${target.address}`}
        onClick={() => {
          // New tab; the status read refetches on focus, so the row clears on return.
          openAuthorizationTab(repairUrl(googleAccountRepairRoute(target)));
        }}
      >
        Reconnect
      </AppButton>
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-sm text-app-fg-3">
          <span className="size-1.5 rounded-full bg-app-amber-4" aria-hidden />
          {reason === "reauth" ? "Sign-in failed" : "Permission not granted"}
        </span>
        <DisconnectControl
          provider="google"
          account={{ id: credentialId, accountLabel: target.address }}
          isGoogle
        />
      </div>
    </div>
  );
}

/**
 * Two-click inline disconnect. For Google the armed state warns that one
 * credential backs every Workspace tile.
 */
function DisconnectControl({
  provider,
  account,
  isGoogle,
}: {
  provider: CredentialProvider;
  /** The credential row to remove, and the label of the toast. */
  account: { id: string; accountLabel: string };
  isGoogle: boolean;
}) {
  const { mutateAsync, isPending } = useDisconnectIntegration(provider);
  const [armed, setArmed] = useState(false);

  async function disconnect() {
    try {
      await mutateAsync(account.id);
      toast.success(`Disconnected ${account.accountLabel}`);
      setArmed(false);
    } catch {
      toast.error("Couldn't disconnect. Try again.");
    }
  }

  if (!armed) {
    return (
      <AppButton variant="ghost" size="sm" onClick={() => setArmed(true)}>
        Disconnect
      </AppButton>
    );
  }

  return (
    <div className="flex min-w-0 items-center justify-end gap-1.5">
      {isGoogle ? (
        <span role="alert" className="truncate text-[11px] text-app-fg-2">
          Removes all Google access
        </span>
      ) : null}
      <AppButton
        variant="ghost"
        size="sm"
        onClick={() => setArmed(false)}
        disabled={isPending}
        autoFocus
      >
        Cancel
      </AppButton>
      <AppButton
        variant="destructive"
        size="sm"
        loading={isPending}
        onClick={() => void disconnect()}
      >
        {isPending ? "Disconnecting…" : "Confirm"}
      </AppButton>
    </div>
  );
}

function formatConnectedDate(iso: string): string {
  const d = new Date(iso);

  if (Number.isNaN(d.getTime())) return "Unknown date";

  return d.toLocaleDateString(undefined, {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}
