import {
  repairCheckResponseSchema,
  type RepairCheckItem,
  type RepairState,
} from "@alfred/contracts/app-errors";
import { useQuery } from "@tanstack/react-query";
import { client } from "~/lib/eden";

/** The prefix of every repair check. A credential change invalidates it. */
export const REPAIR_CHECK_QUERY_KEY = ["integrations", "repair-check"] as const;

/**
 * The server's answer for each repair row, in the order of `items` (ADR-0138 amendment
 * 2026-12-07, decision 1). The browser does not rebuild it from the status reads.
 */
export function useRepairCheck(items: readonly RepairCheckItem[]) {
  return useQuery<RepairState[]>({
    queryKey: [...REPAIR_CHECK_QUERY_KEY, items],
    queryFn: async () => {
      const res = await client.api.integrations.repairs.check.post({ items: [...items] });

      if (res.error) throw new Error(`repair check failed (${res.error.status})`);
      const { states } = repairCheckResponseSchema.parse(res.data);

      // One state for each item, or the answer does not match the question.
      if (states.length !== items.length) throw new Error("repair check answered another list");

      return states;
    },
    enabled: items.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    // A failed check shows each row with a new check, so one retry is enough before that.
    retry: 1,
  });
}
