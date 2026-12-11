import { PartyPopper } from "lucide-react";
import type { ReactNode } from "react";
import { AppEmpty } from "~/components/ui/v2";

export function LibraryEmpty({ query }: { query: string }): ReactNode {
  const isSearching = query.trim().length > 0;
  const title = isSearching ? "No matches" : "No recent artifacts";

  const description = isSearching
    ? `No artifacts match "${query}".`
    : "Generated documents and pages will appear here once Alfred starts producing them.";

  return (
    <AppEmpty
      icon={<PartyPopper size={18} />}
      title={title}
      description={description}
      className="min-h-[280px]"
    />
  );
}
