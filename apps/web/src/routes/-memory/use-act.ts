import type { ClientMutators } from "@alfred/sync";
import { useState } from "react";
import type { Replicache } from "replicache";
import { useReplicache } from "~/lib/replicache/context";
import { toast } from "~/lib/toast";

type Mutate = Replicache<ClientMutators>["mutate"];

interface Act {
  /** True until the local write lands or fails. */
  acting: boolean;
  /**
   * Write to the local store, one write at a time. It gives true when the write landed. A failed
   * write shows `failed` as a toast. The server can still refuse a write that landed.
   */
  act: (write: (mutate: Mutate) => Promise<void>, failed: string) => Promise<boolean>;
}

/** An act of the user on one row of the memory page. */
export function useAct(): Act {
  const rep = useReplicache();
  const [acting, setActing] = useState(false);

  const act: Act["act"] = async (write, failed) => {
    if (acting) return false;
    setActing(true);

    try {
      // With no sync client, nothing can keep the act.
      if (!rep) throw new Error("Sync client not ready.");
      await write(rep.mutate);

      return true;
    } catch {
      toast.error(failed);

      return false;
    } finally {
      setActing(false);
    }
  };

  return { acting, act };
}
