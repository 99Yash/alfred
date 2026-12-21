import { bootPort } from "@alfred/assistant/boot-port";
import type {
  BriefingSlot,
  CalendarContribution,
  GatherProvenance,
  IanaTimezone,
  OfficialWarningsContribution,
  WeatherContribution,
} from "@alfred/contracts";

/** Only the runner supplies the window. The same producers serve gather and a fresh read. */
export interface RefreshRequest {
  userId: string;
  timezone: IanaTimezone;
  date: string;
  slot: BriefingSlot;
  signal?: AbortSignal | undefined;
}

interface Contribution<T> {
  value: T | null;
  provenance: readonly GatherProvenance[];
}

interface BriefingReaders {
  calendar(request: RefreshRequest): Promise<Contribution<CalendarContribution>>;
  forecast(request: RefreshRequest): Promise<Contribution<WeatherContribution>>;
  warnings(request: RefreshRequest): Promise<Contribution<OfficialWarningsContribution>>;
}

/**
 * Surface: daily briefing.
 * Owns/hides: the input reads for the briefing day.
 * Why the seam: tool-runtime cannot depend on briefing gather or settings.
 * Wiring: runtime/adapters/system-tool-product.ts installs, internal/tools/briefing-refresh.ts reads.
 * See: run-surface.md decision 19.
 */
export const briefingReaders = bootPort<BriefingReaders>("briefing input readers");
