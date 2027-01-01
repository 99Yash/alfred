import { Sparkles } from "lucide-react";
import { AppCard } from "~/components/ui/v2";
import { CachedSyncNotice } from "~/components/cached-sync-notice";
import { InstructionsSection } from "./instructions-section";
import { OtherNotesSection, UserNoteSection } from "./notes-sections";
import { ProposedFactCard } from "./proposed-fact-card";
import { SectionHeading } from "./section-heading";
import { useMemoryFacts } from "./use-memory-facts";
import { useMemoryInstructions } from "./use-memory-instructions";
import { useMemoryNotes } from "./use-memory-notes";

export function MemoryPage() {
  const { facts, loading: factsLoading, error, retry, confirmFact, rejectFact } = useMemoryFacts();

  const {
    instructions,
    loading: instructionsLoading,
    synced: instructionsSynced,
    forgetInstruction,
  } = useMemoryInstructions();

  const {
    userNote,
    otherNotes,
    loading: notesLoading,
    synced: notesSynced,
    acts,
  } = useMemoryNotes();

  // Every subscription decides the page: one unread list is not an empty list.
  const loading = factsLoading || instructionsLoading || notesLoading;

  const hasCachedMemory =
    facts.length > 0 || instructions.length > 0 || userNote !== null || otherNotes.length > 0;

  return (
    <div className="scroll-stable min-w-0 flex-1 overflow-y-auto">
      <main className="mx-auto w-full max-w-6xl px-4 py-10 sm:px-6 sm:py-14 lg:px-8">
        <header className="space-y-3 text-center">
          <h1 className="text-[40px] leading-[48px] font-medium tracking-tight text-app-fg-4">
            Memory
          </h1>
          <p className="mx-auto max-w-[44rem] text-sm text-app-fg-3">
            What Alfred knows about you. What you tell Alfred is kept. What Alfred concludes waits
            for you to confirm it.
          </p>
        </header>

        {error && !hasCachedMemory ? (
          <AppCard className="mx-auto mt-12 flex w-full max-w-3xl flex-col items-center justify-center gap-3 px-6 py-12 text-center">
            <p className="text-sm font-medium text-app-fg-4">Memory could not sync</p>
            <p className="max-w-[28rem] text-xs leading-5 text-app-fg-3">{error}</p>
            <button
              type="button"
              onClick={retry}
              className="mt-1 rounded-control bg-app-bg-2 px-3 py-1.5 text-xs font-medium text-app-fg-4 transition-colors outline-none hover:bg-app-bg-3 focus-visible:ring-2 focus-visible:ring-app-purple-2 focus-visible:ring-offset-2 focus-visible:ring-offset-app-background"
            >
              Retry
            </button>
          </AppCard>
        ) : loading ? (
          <AppCard className="mx-auto mt-12 flex w-full max-w-3xl items-center justify-center px-6 py-12 text-center">
            <p className="text-sm font-medium text-app-fg-4">Loading memory…</p>
          </AppCard>
        ) : (
          <div className="mx-auto mt-12 w-full max-w-3xl space-y-12">
            {error ? <CachedSyncNotice subject="memory" error={error} retry={retry} /> : null}
            <UserNoteSection note={userNote} synced={notesSynced} acts={acts} />
            <OtherNotesSection notes={otherNotes} acts={acts} />
            <InstructionsSection
              instructions={instructions}
              synced={instructionsSynced}
              forgetInstruction={forgetInstruction}
            />
            <section className="space-y-3">
              <SectionHeading
                title="Proposed"
                count={facts.length}
                hint="What Alfred concluded. Nothing counts as confirmed until you say so."
              />
              {facts.length === 0 ? (
                <AppCard className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
                  <span
                    className="grid size-10 place-items-center rounded-control bg-app-bg-2 text-app-fg-3"
                    aria-hidden
                  >
                    <Sparkles size={18} />
                  </span>
                  <p className="text-sm font-medium text-app-fg-4">Nothing pending review</p>
                  <p className="max-w-[28rem] text-xs leading-5 text-app-fg-3">
                    When Alfred sees something it isn't sure about, it'll show up here for you to
                    confirm.
                  </p>
                </AppCard>
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {facts.map((fact) => (
                    <li key={fact.id}>
                      <ProposedFactCard
                        fact={fact}
                        onConfirm={() => void confirmFact(fact)}
                        onReject={() => void rejectFact(fact.id)}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
