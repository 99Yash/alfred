import {
  ACTIVITY_OBSERVATION_SOURCES,
  findNotesInputSchema,
  getNoteInputSchema,
  INTEGRATIONS,
  listActivityInputSchema,
  listNotesInputSchema,
  listOutputsInputSchema,
  truncatedCoverage,
  type ActivityList,
  type BriefingOutput,
  type GetNoteResult,
  type NoteOutput,
  type NotePage,
  type ReadCoverage,
} from "@alfred/contracts";
import { historyReaders } from "../../history-reads";
import { itemEvidence } from "../../item-evidence";
import { liveTool, type RegisteredTool } from "../registry";

const recordedSources = ACTIVITY_OBSERVATION_SOURCES.map(
  (slug) => INTEGRATIONS[slug].displayName,
).join(", ");

function activityCoverage(page: Extract<ActivityList, { status: "listed" }>) {
  const gaps = page.coverage.flatMap((entry) => {
    if (entry.state === "live" || entry.cause === "no_record") return [];
    const { source } = entry;

    return [`${source.kind === "integration" ? source.slug : source.serverId}: ${entry.reason}`];
  });

  return {
    ...(gaps.length ? { gaps } : {}),
    ...(page.before === null
      ? {}
      : { morePages: true as const, returned: page.items.length, total: page.matched }),
  };
}

/** One reference for each Note. `happenedAt` is the time of the version that the read gave. */
const noteEvidence = (
  output: readonly Pick<NoteOutput, "ref" | "happenedAt">[],
  depth: "hit" | "body",
  coverage?: ReadCoverage,
) =>
  itemEvidence(
    output.map((item) => ({
      ref: { kind: "record", store: "notes", id: item.ref, depth, version: item.happenedAt },
      item,
    })),
    coverage,
  );

const notePageEvidence = (page: NotePage) =>
  page.status === "listed"
    ? noteEvidence(page.items, "hit", {
        ...(page.next === null ? {} : { morePages: true, returned: page.items.length }),
        ...truncatedCoverage(
          page.items.some((item) => item.statements.length < item.statementsCurrent),
        ),
      })
    : itemEvidence([]);

/**
 * No `outsideText`: a Note is memory, so an address in it never lets a run fetch that address
 * (ADR-0130 decision 3). The run must read the cited source itself.
 */
const noteTool = {
  integration: "system",
  riskTier: "no_risk",
  replay: "safe",
  lifetime: "thread",
  codeModeRead: "ordinary",
} as const;

export const historyTools: readonly RegisteredTool[] = [
  liveTool({
    ...noteTool,
    name: "alfred.notes.find",
    description:
      "Search the Notes: what Alfred knows about the user, people, things, and matters that no connected service owns. Best match first, one page at a time. An unconfirmed statement is weak evidence. No match proves nothing. When `statementsCurrent` is more than the statements given, `alfred.notes.get` reads the rest.",
    inputSchema: findNotesInputSchema,
    execute: async (input, ctx): Promise<NotePage> =>
      historyReaders.read().findNotes(ctx.userId, ctx.timezone, input),
    readEvidence: notePageEvidence,
  }),
  liveTool({
    ...noteTool,
    name: "alfred.notes.get",
    description:
      "Read one Note in full by its ref, one page of statements at a time, the active ones first: the citations and dates of each statement, and the statements that were replaced or that the user rejected. Check the citations before you rely on a statement.",
    inputSchema: getNoteInputSchema,
    execute: async (input, ctx): Promise<GetNoteResult> =>
      historyReaders.read().getNote(ctx.userId, ctx.timezone, input),
    readEvidence: (output) =>
      output.status === "found"
        ? noteEvidence(
            [output.note],
            "body",
            output.next === null
              ? undefined
              : {
                  morePages: true,
                  returned: output.note.statements.length,
                  total: output.note.statementsTotal,
                },
          )
        : itemEvidence([]),
  }),
  liveTool({
    ...noteTool,
    name: "alfred.notes.list",
    description:
      "List the Notes, the last changed first, one page at a time, by kind or by the status of a matter. When `statementsCurrent` is more than the statements given, `alfred.notes.get` reads the rest.",
    inputSchema: listNotesInputSchema,
    execute: async (input, ctx): Promise<NotePage> =>
      historyReaders.read().listNotes(ctx.userId, ctx.timezone, input),
    readEvidence: notePageEvidence,
  }),
  liveTool({
    integration: "system",
    name: "alfred.outputs.list",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    description:
      "Read recent briefings newest first, including historical connection facts that do not establish current health. A suppressed briefing was never sent. Check original sources before relying on a claim.",
    inputSchema: listOutputsInputSchema,
    execute: async ({ limit }, ctx): Promise<BriefingOutput[]> =>
      historyReaders.read().listBriefings({ userId: ctx.userId, limit }),
    readEvidence: (output) =>
      itemEvidence(
        output.map((item) => ({
          ref: { kind: "record", store: "briefings", id: item.ref, depth: "body" },
          item,
        })),
      ),
  }),
  liveTool({
    integration: "system",
    name: "alfred.activity.list",
    riskTier: "no_risk",
    replay: "safe",
    lifetime: "thread",
    codeModeRead: "ordinary",
    outsideText: true,
    description:
      `Read ${recordedSources} acts by ISO since and until (omit both in a briefing), with deliveryWindow shifted earlier for processing and coverage by source. Newest event first. ` +
      "A late act can predate the window. Counts cover all acts, matched counts the filter. Use before with the same filters for older acts. An empty or incomplete record never proves inactivity or current state.",
    inputSchema: listActivityInputSchema,
    execute: async (input, ctx): Promise<ActivityList> => {
      const frozen = ctx.runContext.briefing?.activityWindow;
      const start = input.since === undefined ? frozen?.start : new Date(input.since);
      const end = input.until === undefined ? frozen?.end : new Date(input.until);

      if (start === undefined || end === undefined || start >= end) {
        return {
          status: "invalid_window",
          message:
            "Supply both since and until with since before until, or omit both in a briefing.",
        };
      }

      if (
        frozen &&
        (start.getTime() !== frozen.start.getTime() || end.getTime() !== frozen.end.getTime())
      ) {
        return {
          status: "invalid_window",
          message: "Omit since and until to read the briefing window.",
        };
      }

      return historyReaders
        .read()
        .listActivity(
          { userId: ctx.userId, timezone: ctx.timezone, window: { start, end } },
          input,
        );
    },
    readEvidence: (output) =>
      output.status !== "listed"
        ? itemEvidence([])
        : itemEvidence(
            output.items.map((item) => ({
              ref: { kind: "record", store: "observations", id: item.ref, depth: "hit" },
              item,
            })),
            activityCoverage(output),
          ),
  }),
];
