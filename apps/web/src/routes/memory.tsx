import { createFileRoute } from "@tanstack/react-router";
import { pageMeta } from "~/lib/page-meta";
import { MemoryPage } from "./-memory/memory-page";

/** Memory review over the synced Notes, Instructions, and proposals. */
export const Route = createFileRoute("/memory")({
  head: () => pageMeta({ title: "Memory", path: "/memory" }),
  component: MemoryPage,
});
