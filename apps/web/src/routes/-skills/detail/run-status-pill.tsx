import type { SyncedSkillRun } from "@alfred/sync";
import { StateMark } from "~/components/state-mark";
import { AppPill } from "~/components/ui/v2";
import { RUN_STATUS_DISPLAY } from "~/lib/run-status";

export function RunStatusPill({ status }: { status: SyncedSkillRun["status"] }) {
  const display = RUN_STATUS_DISPLAY[status];
  const { label, tone } = display;

  return (
    <AppPill tone={tone === "muted" ? undefined : tone}>
      <StateMark display={display} size={11} className="mr-1" />
      {label}
    </AppPill>
  );
}
