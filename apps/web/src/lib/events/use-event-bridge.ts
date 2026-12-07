import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { authClient } from "~/lib/auth/auth-client";
import { MCP_CONNECTIONS_QUERY_KEY } from "~/lib/integrations/mcp-connections";
import { REPAIR_CHECK_QUERY_KEY } from "~/lib/integrations/use-repair-check";
import { INTEGRATION_STATUS_QUERY_KEY } from "~/lib/integrations/use-integration-status";
import { openEventStream } from "./stream";
import { assertNever } from "@alfred/contracts";

/** Invalidate React Query caches when SSE events arrive. Mount once, in the app shell. */
export function useEventBridge(): void {
  const queryClient = useQueryClient();
  const { data: session } = authClient.useSession();

  useEffect(() => {
    const userId = session?.user.id;

    if (!userId) return;

    // No `onError`: `EventStreamBanner` shows bus failures and the inbox also polls.
    const close = openEventStream({
      onFrame: (frame) => {
        switch (frame.kind) {
          case "inbox.updated":
            void queryClient.invalidateQueries({ queryKey: ["me", "inbox"] });
            break;
          // A repair offer means the server changed a credential, maybe inside this call. A
          // cached "usable" must not hide the offer, and the status tiles must show the change.
          case "chat.tool":
            if ((frame.payload.connectNudges ?? []).length > 0) {
              void queryClient.invalidateQueries({ queryKey: REPAIR_CHECK_QUERY_KEY });
              void queryClient.invalidateQueries({ queryKey: INTEGRATION_STATUS_QUERY_KEY });
              void queryClient.invalidateQueries({ queryKey: MCP_CONNECTIONS_QUERY_KEY });
            }

            break;
          // Their stream hooks own these kinds; no React Query cache reads them.
          case "agent.progress":
          case "agent.run":
          case "approval.requested":
          case "artifact.delta":
          case "chat.delta":
          case "chat.message":
          case "chat.reasoning":
          case "memory.fact_learned":
          case "tool.call":
            break;
          default:
            return assertNever(frame, "event frame kind");
        }
      },
    });

    return close;
  }, [session?.user.id, queryClient]);
}
