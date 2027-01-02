import {
  getThingInputSchema,
  listThingsInputSchema,
  matchThingsInputSchema,
  thingKindsInputSchema,
  type GetThingResult,
  type ReadCoverage,
  type ThingKindLine,
  type ThingList,
  type ThingMatches,
  type ThingOutput,
} from "@alfred/contracts";
import { historyReaders } from "../../history-reads";
import { itemEvidence } from "../../item-evidence";
import { liveTool, type RegisteredTool } from "../registry";

const thingEvidence = (
  things: readonly ThingOutput[],
  depth: "hit" | "body",
  coverage?: ReadCoverage,
) =>
  itemEvidence(
    things.map((item) => ({
      ref: {
        kind: "record",
        store: item.owner === "none" ? "notes" : "integration_objects",
        id: item.owner === "none" ? item.noteRef : item.ref,
        depth,
        ...(item.happenedAt === null ? {} : { version: item.happenedAt }),
      },
      item,
    })),
    coverage,
  );

const partOf = (returned: number, total: number): ReadCoverage | undefined =>
  returned < total ? { morePages: true, returned, total } : undefined;

/**
 * No `outsideText`: a result can hold the title of a Note, and an address in a Note never lets a run
 * fetch it (ADR-0130 decision 3). The run reads the source itself.
 */
const thingTool = {
  integration: "system",
  riskTier: "no_risk",
  replay: "safe",
  lifetime: "thread",
  codeModeRead: "ordinary",
} as const;

/** The name lookup (docs/theory/run-surface.md section 6, memory.md section 6.2). */
export const thingTools: readonly RegisteredTool[] = [
  liveTool({
    ...thingTool,
    name: "alfred.things.match",
    description:
      "Start here when the user names something: find each repository, pull request, deployment, person, or other thing that the name can mean. The request decides which candidate fits; when more than one fits, ask before you read. `cut` gives the kinds with more candidates. No match does not prove that the thing does not exist.",
    inputSchema: matchThingsInputSchema,
    execute: async ({ query }, ctx): Promise<ThingMatches> =>
      historyReaders.read().matchThings(ctx.userId, query),
    readEvidence: ({ items, cut }) =>
      thingEvidence(
        items.map(({ thing }) => thing),
        "hit",
        cut.length ? { morePages: true, returned: items.length } : undefined,
      ),
  }),
  liveTool({
    ...thingTool,
    name: "alfred.things.kinds",
    description:
      "List each source and kind of thing that Alfred stores, with the count and the newest fact. A source that is absent has no stored thing; it can still be connected.",
    inputSchema: thingKindsInputSchema,
    execute: async (_input, ctx): Promise<ThingKindLine[]> =>
      historyReaders.read().thingKinds(ctx.userId),
    readEvidence: () => itemEvidence([]),
  }),
  liveTool({
    ...thingTool,
    name: "alfred.things.list",
    description:
      "List a set of things across every source, the newest first. A target (`ci_target`, `deployment_target`) holds the current state; an attempt is history. When `total` is more than the items, use more filters.",
    inputSchema: listThingsInputSchema,
    execute: async (input, ctx): Promise<ThingList> =>
      historyReaders.read().listThings(ctx.userId, input),
    readEvidence: ({ items, total }) => thingEvidence(items, "hit", partOf(items.length, total)),
  }),
  liveTool({
    ...thingTool,
    name: "alfred.things.get",
    description:
      "Read one thing by its ref or by any of its keys, with all of its keys. The state is the newest stored fact, so read the source before you say that it is so now. `noteRef` opens with `alfred.notes.get`.",
    inputSchema: getThingInputSchema,
    execute: async ({ ref }, ctx): Promise<GetThingResult> =>
      historyReaders.read().getThing(ctx.userId, ref),
    readEvidence: (output) =>
      output.status === "found" ? thingEvidence([output.thing], "body") : itemEvidence([]),
  }),
];
