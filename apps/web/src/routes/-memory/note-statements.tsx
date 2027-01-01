import { assertNever, newStatementId, NOTE_STATEMENT_PROMPT_MAX } from "@alfred/contracts";
import {
  NOTE_STATEMENT_TEXT_MAX,
  pinFit,
  type SyncedNote,
  type SyncedNoteStatement,
} from "@alfred/sync";
import { Pin } from "lucide-react";
import { useState } from "react";
import { AppButton, AppTextarea } from "~/components/ui/v2";
import { toast } from "~/lib/toast";
import { cn } from "~/lib/utils";
import { useAct } from "./use-act";

/** Who stands behind a statement (memory.md section 3.2). */
const MARK_LINE = {
  user_said: "You said it",
  confirmed: "You confirmed it",
  concluded: "Alfred concluded it",
} as const satisfies Record<SyncedNoteStatement["mark"], string>;

const dayOf = (instant: string) =>
  new Date(instant).toLocaleDateString(undefined, { dateStyle: "medium" });

/** The mark, and when the statement is true. */
function provenanceLine({ mark, trueFrom, trueUntil }: SyncedNoteStatement): string {
  return [
    MARK_LINE[mark],
    ...(trueFrom === null
      ? []
      : [`${new Date(trueFrom) > new Date() ? "starts" : "since"} ${dayOf(trueFrom)}`]),
    ...(trueUntil === null ? [] : [`until ${dayOf(trueUntil)}`]),
  ].join(" · ");
}

/** Pinned first, and then the newest. A Note keeps its newest statement last. */
const inPageOrder = (statements: readonly SyncedNoteStatement[]) =>
  statements.toReversed().toSorted((a, b) => Number(b.pinned) - Number(a.pinned));

export function NoteStatements({ note }: { note: SyncedNote }) {
  return (
    <ul className="divide-y divide-app-bg-3">
      {inPageOrder(note.statements).map((statement) => (
        <StatementRow key={statement.id} note={note} statement={statement} />
      ))}
    </ul>
  );
}

function StatementRow({ note, statement }: { note: SyncedNote; statement: SyncedNoteStatement }) {
  const [editing, setEditing] = useState(false);
  const { acting, act } = useAct();
  const target = { noteId: note.id, statementId: statement.id };

  const setPinned = (pinned: boolean) =>
    void act(
      (mutate) => mutate.noteStatementSetPinned({ ...target, pinned }),
      pinned ? "Couldn't pin that. Try again." : "Couldn't unpin that. Try again.",
    );

  // The server refuses a pin with no room, but a refused act only reverts and gives no reason.
  const pin = () => {
    const fit = pinFit(note, statement);

    switch (fit) {
      case "fits":
        setPinned(true);

        return;
      case "no_room":
        toast.error("No room for this pin. Unpin something first.");

        return;
      case "not_measured":
        toast.info("Your last change is still saving. Try again in a moment.");

        return;
      default:
        assertNever(fit, "pin fit");
    }
  };

  const save = async (text: string) => {
    const saved =
      text === statement.text ||
      (await act(
        (mutate) => mutate.noteStatementEdit({ ...target, newStatementId: newStatementId(), text }),
        "Couldn't save your edit. Try again.",
      ));

    // After a failure, the editor stays open with the draft.
    if (saved) setEditing(false);
  };

  if (editing) {
    return (
      <li className="px-4 py-3">
        <StatementEditor
          text={statement.text}
          saving={acting}
          onCancel={() => setEditing(false)}
          onSave={(text) => void save(text)}
        />
      </li>
    );
  }

  return (
    <li className="flex flex-col gap-2 px-4 py-2.5 text-sm transition-colors hover:bg-app-bg-a1 sm:flex-row sm:items-start sm:gap-3">
      <div className="min-w-0 flex-1">
        <p className="wrap-anywhere whitespace-pre-wrap text-app-fg-4">{statement.text}</p>
        <p className="mt-0.5 flex items-center gap-1.5 text-xs text-app-fg-3">
          {statement.pinned ? <Pin size={11} aria-label="Pinned" className="shrink-0" /> : null}
          {provenanceLine(statement)}
        </p>
        {note.subject === "user" && statement.text.length > NOTE_STATEMENT_PROMPT_MAX ? (
          <p className="mt-0.5 text-xs text-app-fg-3">
            By default, Alfred reads only the first {NOTE_STATEMENT_PROMPT_MAX.toLocaleString()}{" "}
            characters.
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 gap-3 sm:pt-0.5">
        {note.pinRoom === null ? null : (
          <ActButton
            label={statement.pinned ? "unpin" : "pin"}
            statement={statement}
            onClick={statement.pinned ? () => setPinned(false) : pin}
          />
        )}
        <ActButton label="edit" statement={statement} onClick={() => setEditing(true)} />
        <ActButton
          label="not true"
          danger
          statement={statement}
          onClick={() =>
            void act(
              (mutate) => mutate.noteStatementReject(target),
              "Couldn't mark that as not true. Try again.",
            )
          }
        />
        <ActButton
          label="forget"
          danger
          statement={statement}
          onClick={() =>
            void act(
              (mutate) => mutate.noteStatementForget(target),
              "Couldn't forget that. Try again.",
            )
          }
        />
      </div>
    </li>
  );
}

function ActButton({
  label,
  statement,
  danger = false,
  onClick,
}: {
  label: string;
  statement: SyncedNoteStatement;
  danger?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${label}: ${statement.text}`}
      className={cn(
        "text-[11.5px] text-app-fg-3 transition-colors",
        danger ? "hover:text-app-red-4" : "hover:text-app-fg-4",
      )}
    >
      {label}
    </button>
  );
}

function StatementEditor({
  text,
  saving,
  onSave,
  onCancel,
}: {
  text: string;
  /** While it saves, the draft stays as it is and the editor stays open. */
  saving: boolean;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(text);
  const words = draft.trim();

  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();

        if (words !== "") onSave(words);
      }}
    >
      <AppTextarea
        rows={2}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !saving) onCancel();
        }}
        readOnly={saving}
        maxLength={NOTE_STATEMENT_TEXT_MAX}
        aria-label="Statement"
        autoFocus
      />
      <div className="flex gap-1.5">
        <AppButton
          type="submit"
          variant="primary"
          size="sm"
          loading={saving}
          disabled={words === ""}
        >
          Save
        </AppButton>
        <AppButton type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
          Cancel
        </AppButton>
      </div>
    </form>
  );
}
