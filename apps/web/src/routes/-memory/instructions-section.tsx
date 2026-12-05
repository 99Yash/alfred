import { AppCard } from "~/components/ui/v2";
import { SectionHeading } from "./section-heading";
import { useMemoryInstructions } from "./use-memory-instructions";

/** The rules the user gave Alfred, in the user's own words. Edit stays in chat. */
export function InstructionsSection() {
  const { instructions, forgetInstruction } = useMemoryInstructions();

  return (
    <section className="space-y-3">
      <SectionHeading
        title="Instructions"
        count={instructions.length}
        hint="Rules you gave Alfred. To change one, tell Alfred in chat."
      />
      {instructions.length === 0 ? (
        <AppCard className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
          <p className="text-sm font-medium text-app-fg-4">No instructions yet</p>
          <p className="max-w-[28rem] text-xs leading-5 text-app-fg-3">
            Tell Alfred a rule in chat, like “stop showing me mail from Acme.” It lands here.
          </p>
        </AppCard>
      ) : (
        <AppCard padded={false}>
          <ul className="divide-y divide-app-bg-3">
            {instructions.map((instruction) => (
              <li
                key={instruction.id}
                className="flex items-center gap-3 px-4 py-2.5 text-sm transition-colors hover:bg-app-bg-a1"
              >
                <span className="flex-1 text-app-fg-4">{instruction.phrasing}</span>
                <button
                  type="button"
                  onClick={() => void forgetInstruction(instruction.id)}
                  className="text-[11.5px] text-app-fg-3 transition-colors hover:text-app-red-4"
                >
                  forget
                </button>
              </li>
            ))}
          </ul>
        </AppCard>
      )}
    </section>
  );
}
