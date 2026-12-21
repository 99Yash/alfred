import {
  ACTIVITY_OBSERVATION_SOURCES,
  INTEGRATIONS,
  listActivityInputSchema,
  listOutputsInputSchema,
  type ActivityList,
  type BriefingOutput,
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

export const historyTools: readonly RegisteredTool[] = [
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
