import { IntegrationIcon, type IntegrationBrand } from "~/lib/integrations/integration-icons";

export function ProviderTile({
  brand,
  connected,
  needsReauth,
}: {
  brand: IntegrationBrand;
  connected: boolean;
  needsReauth: boolean;
}) {
  // The coin artwork fills the circle; no neutral box.
  return (
    <IntegrationIcon
      brand={brand}
      connected={connected}
      needsReauth={needsReauth}
      className="size-9 rounded-full"
    />
  );
}
