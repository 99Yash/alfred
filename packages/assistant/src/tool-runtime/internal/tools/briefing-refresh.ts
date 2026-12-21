import {
  briefingRefreshInput,
  type CalendarContribution,
  type GatherProvenance,
  type OfficialWarningsContribution,
  type WeatherContribution,
} from "@alfred/contracts";
import { briefingReaders } from "../../briefing-refresh";
import { itemEvidence } from "../../item-evidence";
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

function gaps(entries: readonly GatherProvenance[]): string[] {
  return entries.flatMap((entry) =>
    entry.state === "unavailable" || entry.state === "fallback" ? [entry.reason] : [],
  );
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
      const { value, provenance } = await briefingReaders.read().calendar(request(ctx));

      const output: CalendarRefresh = { value, gaps: gaps(provenance) };

      const evidence = itemEvidence(
        (value?.events ?? []).map((item) => ({
          ref: { kind: "record", store: "calendar", id: item.eventId, depth: "body" },
          item,
        })),
      );

      // Keep repair targets out of the guest value. Dispatch records them even on partial success.
      const repairs = provenance.flatMap((entry) =>
        entry.state === "unavailable" && entry.recovery.kind === "reconnect"
          ? connectNudgesFromFix(entry.recovery)
          : [],
      );

      return Object.assign(readResult(output, evidence), { repairs });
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
    execute: async (_, ctx): Promise<ForecastRefresh> => {
      const { value, provenance } = await briefingReaders.read().forecast(request(ctx));

      return { value, gaps: gaps(provenance) };
    },
    readEvidence: ({ value }) =>
      itemEvidence(
        value === null
          ? []
          : [
              {
                ref: { kind: "web", url: "https://open-meteo.com/", depth: "body" },
                item: value,
              },
            ],
      ),
  }),
  liveTool({
    ...refresh,
    integration: "system",
    name: "integrations.weather.warnings",
    description:
      "Check official hazard feeds again for the user's place and briefing day. Check gaps for incomplete coverage.",
    outsideText: true,
    execute: async (_, ctx): Promise<WarningsRefresh> => {
      const { value, provenance } = await briefingReaders.read().warnings(request(ctx));

      return { value, gaps: gaps(provenance) };
    },
    readEvidence: ({ value }) =>
      itemEvidence(
        (value?.items ?? []).flatMap((item) =>
          item.url === undefined
            ? []
            : [{ ref: { kind: "web" as const, url: item.url, depth: "body" as const }, item }],
        ),
      ),
  }),
];
