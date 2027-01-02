import {
  assertNever,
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
import { itemEvidence, type DeliveredItem } from "../../item-evidence";
import { liveTool, type RegisteredTool } from "../registry";

/**
 * The evidence of one thing. `item` is all that the read gave about it, so a change of any part
 * changes the hash.
 * - A Note thing is a `hit`: the read gives the header of the Note, and no statement (ADR-0124).
 * - A repository has no row. Code derives it from the rows in it, so it has its own store name.
 */
const thingItem = (thing: ThingOutput, item: unknown, depth: "hit" | "body"): DeliveredItem => ({
  ref: {
    kind: "record",
    ...(thing.owner === "none"
      ? { store: "notes", id: thing.noteRef, depth: "hit" }
      : {
          store: thing.state === null ? "derived_repository" : "integration_objects",
          id: thing.ref,
          depth,
        }),
    ...(thing.happenedAt === null ? {} : { version: thing.happenedAt }),
  },
  item,
});

const hits = (things: readonly ThingOutput[]): DeliveredItem[] =>
  things.map((thing) => thingItem(thing, thing, "hit"));

const partOf = (returned: number, total: number): ReadCoverage | undefined =>
  returned < total ? { truncated: true, returned, total } : undefined;

function getEvidence(output: GetThingResult) {
  const gaps = output.gaps ? { gaps: output.gaps } : undefined;

  switch (output.status) {
    case "found":
      return itemEvidence([thingItem(output.thing, output, "body")], gaps);
    case "ambiguous":
      return itemEvidence(hits(output.candidates), {
        ...partOf(output.candidates.length, output.total),
        ...gaps,
      });
    case "not_found":
      return itemEvidence([], gaps);
    default:
      return assertNever(output, "thing result");
  }
}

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
  codeModeDescription: "full",
} as const;

/** The name lookup (docs/theory/run-surface.md section 6, memory.md section 6.2). */
export const thingTools: readonly RegisteredTool[] = [
  liveTool({
    ...thingTool,
    name: "alfred.things.match",
    description:
      "Start here when the user names something: find each thing that a name, URL, id, sha, branch, or number (`#12`) can mean. The request decides which candidate fits. When more than one fits, ask before you read. `cut` gives the kinds with more candidates. No match does not prove that the thing does not exist. A repository stands for the CI runs and deployments in it: list them by `repository`.",
    inputSchema: matchThingsInputSchema,
    execute: async ({ query }, ctx): Promise<ThingMatches> =>
      historyReaders.read().matchThings(ctx.userId, query),
    readEvidence: ({ items, cut, gaps }) =>
      itemEvidence(
        items.map((item) => thingItem(item.thing, item, "hit")),
        {
          ...(cut.length ? { truncated: true, returned: items.length } : {}),
          ...(gaps ? { gaps } : {}),
        },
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
    readEvidence: (lines) =>
      itemEvidence(
        lines.map((line) => ({
          ref: {
            kind: "record",
            store: "thing_kinds",
            id: `${line.source}:${line.kind}`,
            depth: "body",
            ...(line.newestFactAt === null ? {} : { version: line.newestFactAt }),
          },
          item: line,
        })),
      ),
  }),
  liveTool({
    ...thingTool,
    name: "alfred.things.list",
    description:
      "List a set of things across every source, the newest first. A target (`ci_target`, `deployment_target`) holds the current state; an attempt is history. `next` continues the list.",
    inputSchema: listThingsInputSchema,
    execute: async (input, ctx): Promise<ThingList> =>
      historyReaders.read().listThings(ctx.userId, input),
    readEvidence: ({ items, total, next }) =>
      itemEvidence(
        hits(items),
        next === null ? undefined : { morePages: true, returned: items.length, total },
      ),
  }),
  liveTool({
    ...thingTool,
    name: "alfred.things.get",
    description:
      "Read one thing by its ref or by any of its keys, with all of its keys. When things share the key, `candidates` gives them: ask which one. The state is the newest stored fact, so read the source before you say that it is so now. `noteRef` opens with `alfred.notes.get`.",
    inputSchema: getThingInputSchema,
    execute: async ({ ref }, ctx): Promise<GetThingResult> =>
      historyReaders.read().getThing(ctx.userId, ref),
    readEvidence: getEvidence,
  }),
];
