import type { SyncedNote } from "@alfred/sync";
import { AppCard } from "~/components/ui/v2";
import { NoteStatements } from "./note-statements";
import { SectionHeading } from "./section-heading";
import { SettingsLink } from "./settings-link";

/** The user Note: what each run of Alfred reads about the user. */
export function UserNoteSection({
  note,
  synced,
}: {
  note: SyncedNote | null;
  /** False when a pull failed before any Note reached this device. */
  synced: boolean;
}) {
  return (
    <section className="space-y-3">
      <SectionHeading
        title="About you"
        count={note?.statements.length ?? 0}
        hint="Alfred reads this as it works. Pin what it should read first."
      />
      {note ? (
        <AppCard padded={false}>
          <NoteStatements note={note} />
        </AppCard>
      ) : (
        <AppCard className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
          <p className="text-sm font-medium text-app-fg-4">
            {synced ? "Nothing here yet" : "Your notes haven’t synced yet"}
          </p>
          {synced ? (
            <p className="max-w-[28rem] text-xs leading-5 text-app-fg-3">
              What Alfred learns about you lands here, once you confirm it.
            </p>
          ) : null}
        </AppCard>
      )}
      {note && note.pinRoom !== null && note.pinRoom < 0 ? (
        <p className="px-1 text-xs text-app-amber-4">
          Your pins are too long for Alfred to read them all. Unpin something.
        </p>
      ) : null}
      <p className="px-1 text-xs text-app-fg-3">
        Your city and your background live in <SettingsLink />.
      </p>
    </section>
  );
}

/** The Notes about people and things. Alfred reads one when it needs it, so they have no pins. */
export function OtherNotesSection({ notes }: { notes: SyncedNote[] }) {
  if (notes.length === 0) return null;

  return (
    <section className="space-y-3">
      <SectionHeading
        title="People and things"
        count={notes.length}
        hint="Alfred looks these up when they matter."
      />
      <ul className="flex flex-col gap-1.5">
        {notes.map((note) => (
          <li key={note.id}>
            <AppCard padded={false}>
              <h3 className="px-4 pt-3 text-[13px] font-medium wrap-anywhere text-app-fg-4">
                {note.title}
              </h3>
              <NoteStatements note={note} />
            </AppCard>
          </li>
        ))}
      </ul>
    </section>
  );
}
