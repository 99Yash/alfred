import type { SyncedInstruction } from "@alfred/sync";
import { AppCard } from "~/components/ui/v2";
import { SectionHeading } from "./section-heading";

/** Where an Instruction applies. Null for every mailbox, which needs no note. */
function mailboxNote(mailbox: SyncedInstruction["mailbox"]): string | null {
  if (mailbox === null) return null;

  return mailbox.address === null
    ? "Only for a mailbox that is no longer connected"
    : `Only for ${mailbox.address}`;
}

/** The rules the user gave Alfred, in the user's own words. Edit stays in chat. */
export function InstructionsSection({
  instructions,
  synced,
  forgetInstruction,
}: {
  instructions: SyncedInstruction[];
  /** False when a pull failed before any Instruction reached this device. */
  synced: boolean;
  forgetInstruction: (instruction: SyncedInstruction) => Promise<void>;
}) {
  return (
    <section className="space-y-3">
      <SectionHeading
        title="Instructions"
        count={instructions.length}
        hint="Rules you gave Alfred. To change one, tell Alfred in chat."
      />
      {!synced ? (
        <AppCard className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
          <p className="text-sm font-medium text-app-fg-4">Instructions haven’t synced yet</p>
        </AppCard>
      ) : instructions.length === 0 ? (
        <AppCard className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
          <p className="text-sm font-medium text-app-fg-4">No instructions yet</p>
          <p className="max-w-[28rem] text-xs leading-5 text-app-fg-3">
            Tell Alfred a rule in chat, like “stop showing me mail from Acme.” It lands here.
          </p>
        </AppCard>
      ) : (
        <AppCard padded={false}>
          <ul className="divide-y divide-app-bg-3">
            {instructions.map((instruction) => {
              const note = mailboxNote(instruction.mailbox);

              return (
                <li
                  key={instruction.id}
                  className="flex items-start gap-3 px-4 py-2.5 text-sm transition-colors hover:bg-app-bg-a1"
                >
                  <div className="min-w-0 flex-1">
                    <p className="wrap-anywhere text-app-fg-4">{instruction.words}</p>
                    {note ? <p className="mt-0.5 text-xs text-app-fg-3">{note}</p> : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => void forgetInstruction(instruction)}
                    aria-label={`Forget instruction: ${instruction.words}${note ? `. ${note}` : ""}`}
                    className="shrink-0 text-[11.5px] text-app-fg-3 transition-colors hover:text-app-red-4"
                  >
                    forget
                  </button>
                </li>
              );
            })}
          </ul>
        </AppCard>
      )}
    </section>
  );
}
