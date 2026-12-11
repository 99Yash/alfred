import { Link } from "@tanstack/react-router";
import type { DecisionOutcome } from "./decide-approval";
import { useApprovalDecision, type QuestionDecision } from "./use-approval-decision";
import { Workflow } from "lucide-react";
import { AppCard } from "~/components/ui/v2";
import { cn } from "~/lib/utils";
import { formatDateTime } from "~/lib/date-format";
import { shortId, triggerLabel } from "./format";
import { QuestionSheet } from "./question-sheet";
import type { QuestionStaging } from "./ask-user";

/**
 * A parked `alfred.run.ask` question in the approvals queue (ADR-0099).
 * Shares {@link QuestionSheet} with the chat card; leads with row metadata,
 * since a queue has no transcript to say where the question came from.
 * No tool chip: it would repeat the headline.
 */
export function QuestionApprovalCard({
  question,
  onDecide,
}: {
  question: QuestionStaging;
  /** Throws with a message on failure. */
  onDecide: (decision: QuestionDecision) => Promise<DecisionOutcome>;
}) {
  const staging = question.staging;

  const { draftInput, setDraftInput, busy, decided, error, approveDecision, run } =
    useApprovalDecision(staging);

  // Replicache removes a decided card; a restaged one re-seeds with its new input. Either way `busy` needs no cleanup.
  const decide = (decision: QuestionDecision) =>
    void run(async () => {
      await onDecide(decision);
    });

  const count = question.input.questions.length;

  return (
    <AppCard padded={false}>
      <div className="p-5 pb-4">
        <div className="flex items-start gap-3">
          <img
            src="/images/logo/alfred-logo.svg"
            alt=""
            className="size-8 shrink-0 rounded-control"
          />
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] leading-snug font-medium text-pretty text-app-fg-4">
              {count === 1 ? "Alfred has a question" : `Alfred has ${count} questions`}
            </h2>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-app-fg-3">
              <Link
                to="/workflows/$workflow"
                params={{ workflow: staging.workflowSlug }}
                className={cn(
                  "inline-flex items-center gap-1 rounded-control-xs font-medium transition-colors hover:text-app-fg-4",
                  "app-focus",
                )}
              >
                <Workflow size={12} />
                {staging.workflowName}
              </Link>
              <span className="text-app-fg-2">·</span>
              <span>{triggerLabel(staging.trigger)}</span>
              <span className="text-app-fg-2">·</span>
              <span className="font-mono">{shortId(staging.runId)}</span>
              <span className="text-app-fg-2">·</span>
              <span className="tabular-nums">
                {formatDateTime(staging.createdAt, { today: "sentence" })}
              </span>
            </div>
          </div>
        </div>
      </div>

      <QuestionSheet
        question={question}
        draftInput={draftInput}
        onDraftChange={setDraftInput}
        busy={busy}
        decided={decided}
        error={error}
        idPrefix={`app-question-${staging.id}`}
        settledLabel="Continuing…"
        // The page can hold many questions, so ⌥digit answers the one that has focus.
        optionKeys="panel"
        className="p-5"
        onContinue={() => decide(approveDecision())}
        // A dismissal is the answer: a plain reason-less reject.
        onDismiss={() => decide({ decision: "reject", expectedRowVersion: staging.rowVersion })}
      />
    </AppCard>
  );
}
