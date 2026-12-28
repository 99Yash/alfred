import type { SyncedSkill, SyncedSkillRevision } from "@alfred/sync";
import { useMemo, useState } from "react";
import { RelativeTime } from "~/components/relative-time";
import { AppButton, AppCard } from "~/components/ui/v2";
import { responseErrorMessage } from "~/lib/api-error";
import { client } from "~/lib/eden";
import { cn } from "~/lib/utils";
import { lineDiff, type DiffLine } from "./line-diff";

const LINE = {
  same: { sign: " ", label: null, className: "text-app-fg-3" },
  added: { sign: "+", label: "Added: ", className: "bg-app-green-1 text-app-green-4" },
  removed: { sign: "−", label: "Removed: ", className: "bg-app-red-1 text-app-red-4" },
} satisfies Record<DiffLine["kind"], { sign: string; label: string | null; className: string }>;

/** A body that Alfred wrote. The skill does not use it until the owner accepts it (ADR-0136). */
export function ProposedUpdate({
  skill,
  live,
  proposal,
}: {
  skill: SyncedSkill;
  live: SyncedSkillRevision | null;
  proposal: SyncedSkillRevision;
}) {
  const [deciding, setDeciding] = useState<"accept" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const liveBody = live?.body ?? null;

  const lines = useMemo(
    (): DiffLine[] =>
      liveBody === null
        ? proposal.body.split("\n").map((text, index) => ({ id: `${index}`, kind: "added", text }))
        : lineDiff(liveBody, proposal.body),
    [liveBody, proposal.body],
  );

  const stale = proposal.baseRevisionId !== skill.currentRevisionId;

  const newName =
    proposal.proposedName && proposal.proposedName !== skill.name ? proposal.proposedName : null;

  // After a success the buttons stay disabled, because the next sync removes this card.
  const decide = async (decision: "accept" | "reject") => {
    setDeciding(decision);
    setError(null);

    try {
      const response = await client.api
        .skills({ id: skill.id })
        .revisions({ revisionId: proposal.id })
        .decision.post({ decision });

      if (response.error) {
        throw new Error(
          responseErrorMessage(response.error.value, response.error.status, "Update skill"),
        );
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Failed to update skill");
      setDeciding(null);
    }
  };

  return (
    <section className="space-y-3" aria-labelledby="proposed-update-heading">
      <div className="px-1">
        <div className="flex items-baseline gap-2">
          <h2 id="proposed-update-heading" className="text-[15px] font-medium text-app-fg-4">
            Proposed update
          </h2>
          <RelativeTime
            iso={proposal.createdAt}
            prefix="Written"
            className="text-[11px] text-app-fg-2 tabular-nums"
          />
        </div>
        <p className="mt-1 text-xs text-app-fg-3">
          {stale
            ? "The skill changed after this was written. Reject it, then learn again."
            : "Nothing changes until you accept."}
        </p>
      </div>
      <AppCard className="space-y-4 px-5 py-4">
        {newName ? (
          <p className="text-sm text-app-fg-3">
            New name: <span className="font-medium text-app-fg-4">{newName}</span>
          </p>
        ) : null}
        <ul className="font-mono text-[12.5px] leading-6">
          {lines.map((line) => {
            const { sign, label, className } = LINE[line.kind];

            return (
              <li key={line.id} className={cn("flex gap-2 px-2", className)}>
                <span aria-hidden className="shrink-0 whitespace-pre select-none">
                  {sign}
                </span>
                {label ? <span className="sr-only">{label}</span> : null}
                <span className="min-w-0 flex-1 wrap-break-word whitespace-pre-wrap">
                  {line.text}
                </span>
              </li>
            );
          })}
        </ul>
        <div className="flex items-center justify-end gap-2">
          <AppButton
            variant="ghost"
            size="sm"
            disabled={deciding !== null}
            loading={deciding === "reject"}
            onClick={() => void decide("reject")}
          >
            Reject
          </AppButton>
          {stale ? null : (
            <AppButton
              variant="primary"
              size="sm"
              disabled={deciding !== null}
              loading={deciding === "accept"}
              onClick={() => void decide("accept")}
            >
              Accept
            </AppButton>
          )}
        </div>
      </AppCard>
      {error ? (
        <p role="alert" className="px-1 text-xs text-app-red-4">
          {error}
        </p>
      ) : null}
    </section>
  );
}
