import {
  briefingRefreshInput,
  type CalendarContribution,
  type Sourced,
  type OfficialWarningsContribution,
  type WeatherContribution,
} from "@alfred/contracts";
import { briefingReaders } from "../../briefing-refresh";
import { itemEvidence, recordByIdentity, type DeliveredItem } from "../../item-evidence";
import { liveTool, readResult, type RegisteredTool, type ToolExecuteContext } from "../registry";
import { connectNudgesFromFix } from "../result-routing";

/** A null value is a failed read. Partial reads keep the results and the gaps together. */
interface Refresh<T> {
  value: T | null;
  gaps: string[];
}

export type CalendarRefresh = Refresh<CalendarContribution>;

export type ForecastRefresh = Refresh<WeatherContribution>;

export type WarningsRefresh = Refresh<OfficialWarningsContribution>;

function request(ctx: ToolExecuteContext) {
  const window = ctx.runContext.briefing;

  if (!window) throw new Error("A briefing refresh requires a briefing window.");
  ctx.abortSignal?.throwIfAborted();

  return {
    userId: ctx.userId,
    timezone: ctx.timezone,
    date: window.date,
    slot: window.slot,
    signal: ctx.abortSignal,
  };
}

/** Project one sourced read into guest data and host facts. The guest cannot omit the latter. */
function refreshResult<T>({ value, provenance }: Sourced<T | null>, items: DeliveredItem[]) {
  const gaps = provenance.flatMap((entry) =>
    entry.state === "unavailable" || entry.state === "fallback" ? [entry.reason] : [],
  );

  const output: Refresh<T> = { value, gaps };

  const cut = provenance.find(
    (entry) => entry.state === "unavailable" && entry.cause === "truncated",
  );

  const evidence = itemEvidence(items, {
    ...cut?.coverage,
    ...(gaps.length ? { gaps } : {}),
    ...(value === null ? { failed: true } : {}),
  });

  const repairs = provenance.flatMap((entry) =>
    entry.state === "unavailable" && entry.recovery.kind === "reconnect"
      ? connectNudgesFromFix(entry.recovery)
      : [],
  );

  return Object.assign(readResult(output, evidence), { repairs });
}

const refresh = {
  riskTier: "no_risk",
  replay: "safe",
  lifetime: "thread",
  codeModeRead: "ordinary",
  availability: { requiresBriefing: true },
  inputSchema: briefingRefreshInput,
} as const;

export const briefingRefreshTools: readonly RegisteredTool[] = [
  liveTool({
    ...refresh,
    integration: "calendar",
    name: "integrations.calendar.refresh",
    description:
      "Read the briefing calendar again across the connected accounts. Check gaps even when events were returned.",
    outsideText: true,
    execute: async (_, ctx) => {
      const read = await briefingReaders.read().calendar(request(ctx));

      return refreshResult(
        read,
        (read.value?.events ?? []).map((item) => ({
          ref: { kind: "record", store: "calendar", id: item.eventId, depth: "body" },
          item,
        })),
      );
    },
    readEvidence: "returned_by_execute",
    effects: ({ repairs }) => (repairs.length ? { connectNudges: repairs } : {}),
  }),
  liveTool({
    ...refresh,
    integration: "system",
    name: "integrations.weather.forecast",
    description:
      "Read Open-Meteo again for the user's place and briefing day. Check gaps for a default city.",
    execute: async (_, ctx) => {
      const read = await briefingReaders.read().forecast(request(ctx));

      return refreshResult(
        read,
        read.value === null
          ? []
          : [
              {
                ref: { kind: "web", url: "https://open-meteo.com/", depth: "body" },
                item: read.value,
              },
            ],
      );
    },
    readEvidence: "returned_by_execute",
  }),
  liveTool({
    ...refresh,
    integration: "system",
    name: "integrations.weather.warnings",
    description:
      "Check official hazard feeds again for the user's place and briefing day. Check gaps for incomplete coverage.",
    outsideText: true,
    execute: async (_, ctx) => {
      const read = await briefingReaders.read().warnings(request(ctx));

      return refreshResult(
        read,
        (read.value?.items ?? []).map((item): DeliveredItem => {
          if (item.url) return { ref: { kind: "web", url: item.url, depth: "body" }, item };
          // A bulletin can have no public URL. Its identity survives a change of severity or expiry.
          const { source, issuer, event, area, onset } = item;

          return recordByIdentity(
            "official_warnings",
            { source, issuer, event, area, onset },
            item,
          );
        }),
      );
    },
    readEvidence: "returned_by_execute",
  }),
];
