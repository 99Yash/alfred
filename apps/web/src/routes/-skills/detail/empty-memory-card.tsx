import { Sparkles } from "lucide-react";
import { AppCard, AppEmpty } from "~/components/ui/v2";
import { Kbd } from "./kbd";

export function EmptyMemoryCard() {
  return (
    <AppCard padded={false}>
      <AppEmpty
        icon={<Sparkles size={18} />}
        title="No memory yet"
        description={
          <>
            Add instructions above and press <Kbd inline>⌘↵</Kbd> to author the first revision.
          </>
        }
      />
    </AppCard>
  );
}
