import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, Copy } from "lucide-react";
import { use } from "react";
import type { Components, ExtraProps } from "react-markdown";
import { appMenuItemClass, appMenuSurfaceClass } from "~/components/ui/v2";
import { AppThemeContext } from "~/components/ui/v2/theme";
import { useCopyToClipboard } from "~/hooks/use-copy-to-clipboard";
import { cn } from "~/lib/utils";
import { tableToCsv, tableToHtml, tableToMarkdown } from "./table-copy";

type HastElement = NonNullable<ExtraProps["node"]>;

/**
 * A GFM table with a copy menu. The wrapper hugs the table and keeps a right gutter for the
 * control, so the control sits next to the table's top-right corner and never covers a cell.
 * The table keeps its own horizontal scroll from the host's `[&_table]` rules.
 */
export const MarkdownTable: NonNullable<Components["table"]> = ({ node, ...props }) => (
  <div className="group/table relative w-fit max-w-full pr-8">
    <table {...props} />
    {node ? <TableCopyMenu table={node} /> : null}
  </div>
);

/**
 * Markdown and CSV copy as text. "Rich text" writes `text/html` with the markdown as the
 * `text/plain` fallback, so Gmail and Google Docs paste a real table.
 */
function TableCopyMenu({ table }: { table: HastElement }) {
  // A portal leaves the theme subtree, so the menu sets the theme again. No provider: the media query decides.
  const dataTheme = use(AppThemeContext)?.resolved;
  const { copied, copy } = useCopyToClipboard();
  const label = copied ? "Copied" : "Copy table";

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger
        aria-label={label}
        title={label}
        className={cn(
          "absolute top-0 right-0 grid size-6 place-items-center rounded-control-sm",
          "border border-app-bg-3/70 bg-app-bg-1 text-app-fg-2 shadow-sm",
          "app-press transition-[opacity,color] duration-150 hover:text-app-fg-4",
          "outline-none focus-visible:ring-2 focus-visible:ring-app-purple-2",
          // Hidden until the table is hovered or a key focuses the control; always shown on touch.
          "opacity-0 group-hover/table:opacity-100 group-has-focus-visible/table:opacity-100",
          "data-[state=open]:opacity-100 pointer-coarse:opacity-100",
          copied && "opacity-100",
        )}
      >
        {copied ? (
          <Check size={13} aria-hidden className="text-app-green-4" />
        ) : (
          <Copy size={13} aria-hidden />
        )}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          data-app-theme={dataTheme}
          className={cn(appMenuSurfaceClass, "min-w-[180px]")}
          align="end"
          sideOffset={4}
        >
          <DropdownMenu.Item
            className={appMenuItemClass}
            onSelect={() => copy(tableToMarkdown(table))}
          >
            Copy as Markdown
          </DropdownMenu.Item>
          <DropdownMenu.Item className={appMenuItemClass} onSelect={() => copy(tableToCsv(table))}>
            Copy as CSV
          </DropdownMenu.Item>
          <DropdownMenu.Item
            className={appMenuItemClass}
            onSelect={() => copy(tableToMarkdown(table), tableToHtml(table))}
          >
            Copy as rich text
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
