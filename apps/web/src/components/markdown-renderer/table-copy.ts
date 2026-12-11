import { escapeHtml, isNonEmptyString } from "@alfred/contracts";
import type { ExtraProps } from "react-markdown";

/**
 * Serialize a rendered GFM table from its hast node, the tree react-markdown hands each
 * component. The node is the parsed table, so no DOM read and no rendered chrome enter the copy.
 */

type HastElement = NonNullable<ExtraProps["node"]>;

type HastChild = HastElement["children"][number];

type Align = "left" | "center" | "right" | undefined;

interface TableCell {
  align: Align;
  children: HastChild[];
}

interface TableRow {
  header: boolean;
  cells: TableCell[];
}

function childElements(node: HastElement, ...tagNames: string[]): HastElement[] {
  return node.children.filter(
    (child): child is HastElement => child.type === "element" && tagNames.includes(child.tagName),
  );
}

function alignOf(cell: HastElement): Align {
  const { align } = cell.properties;

  return align === "left" || align === "center" || align === "right" ? align : undefined;
}

function rowsOf(table: HastElement): TableRow[] {
  return childElements(table, "thead", "tbody").flatMap((section) =>
    childElements(section, "tr").map((row) => ({
      header: section.tagName === "thead",
      cells: childElements(row, "th", "td").map((cell) => ({
        align: alignOf(cell),
        children: cell.children,
      })),
    })),
  );
}

function stringProperty(node: HastElement, name: string): string | undefined {
  const value = node.properties[name];

  return isNonEmptyString(value) ? value : undefined;
}

function isKatex(node: HastElement): boolean {
  const { className } = node.properties;

  return Array.isArray(className) && className.includes("katex");
}

/** The TeX source that rehype-katex keeps in a MathML `annotation`. */
function texOf(node: HastElement): string | undefined {
  for (const child of node.children) {
    if (child.type !== "element") continue;

    if (child.tagName === "annotation") return plainText(child.children);

    const nested = texOf(child);

    if (nested !== undefined) return nested;
  }

  return undefined;
}

/** A childless element, such as a briefing entity chip, reads its `label` property. */
function leafLabel(node: HastElement): string | undefined {
  return node.children.length === 0 ? stringProperty(node, "label") : undefined;
}

/** The text a reader sees. A `<br>` is a newline; the CSV quote keeps it in the field. */
function plainText(nodes: readonly HastChild[]): string {
  return nodes
    .map((node) => {
      if (node.type === "text") return node.value;

      if (node.type !== "element") return "";

      if (node.tagName === "br") return "\n";

      if (node.tagName === "img") return stringProperty(node, "alt") ?? "";

      if (isKatex(node)) return texOf(node) ?? "";

      return leafLabel(node) ?? plainText(node.children);
    })
    .join("");
}

/** A pipe ends a GFM cell, also inside a code span, so it is escaped everywhere. */
function escapeCellPipes(text: string): string {
  return text.replaceAll("|", "\\|");
}

function codeSpan(code: string): string {
  const longestRun = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";

  return `${fence}${pad}${code}${pad}${fence}`;
}

function markdownLink(text: string, href: string | undefined): string {
  if (href === undefined) return text;

  // An autolink prints its URL as its text; keep it bare.
  return text === href ? href : `[${text}](${href})`;
}

/** Inline markdown for one cell. Plain text keeps its characters; only the pipe is escaped. */
function markdownInline(nodes: readonly HastChild[]): string {
  return nodes
    .map((node) => {
      if (node.type === "text") return escapeCellPipes(node.value);

      if (node.type !== "element") return "";

      const inner = () => markdownInline(node.children);

      switch (node.tagName) {
        case "br":
          return "<br>";
        case "strong":
        case "b":
          return `**${inner()}**`;
        case "em":
        case "i":
          return `*${inner()}*`;
        case "del":
        case "s":
          return `~~${inner()}~~`;
        case "code":
          return escapeCellPipes(codeSpan(plainText(node.children)));
        case "a":
          return markdownLink(inner(), stringProperty(node, "href"));
        case "img":
          return `![${stringProperty(node, "alt") ?? ""}](${stringProperty(node, "src") ?? ""})`;
        default:
          break;
      }

      if (isKatex(node)) return escapeCellPipes(`$$${texOf(node) ?? ""}$$`);

      const label = leafLabel(node);

      if (label !== undefined) {
        return escapeCellPipes(markdownLink(label, stringProperty(node, "href")));
      }

      return inner();
    })
    .join("");
}

const SAFE_HREF = /^(https?:|mailto:)/i;

/**
 * Inline HTML for one cell. Only semantic tags pass; an image pastes as its alt text, so
 * a pasted table makes no remote request.
 */
function htmlInline(nodes: readonly HastChild[]): string {
  return nodes
    .map((node) => {
      if (node.type === "text") return escapeHtml(node.value);

      if (node.type !== "element") return "";

      const inner = () => htmlInline(node.children);

      switch (node.tagName) {
        case "br":
          return "<br>";
        case "strong":
        case "b":
          return `<strong>${inner()}</strong>`;
        case "em":
        case "i":
          return `<em>${inner()}</em>`;
        case "del":
        case "s":
          return `<del>${inner()}</del>`;
        case "code":
          return `<code>${escapeHtml(plainText(node.children))}</code>`;
        case "img":
          return escapeHtml(stringProperty(node, "alt") ?? "");
        default:
          break;
      }

      if (isKatex(node)) return `<code>${escapeHtml(texOf(node) ?? "")}</code>`;

      const label = leafLabel(node);
      const text = label === undefined ? inner() : escapeHtml(label);
      const href = stringProperty(node, "href");

      if ((node.tagName === "a" || label !== undefined) && href && SAFE_HREF.test(href)) {
        return `<a href="${escapeHtml(href)}">${text}</a>`;
      }

      return text;
    })
    .join("");
}

function columnCount(rows: readonly TableRow[]): number {
  return Math.max(0, ...rows.map((row) => row.cells.length));
}

/** Pad a short row with empty cells, so every value stays under its header. */
function paddedCells(row: TableRow, columns: number): (TableCell | undefined)[] {
  return Array.from({ length: columns }, (_, index) => row.cells[index]);
}

const MARKDOWN_RULE = {
  none: "---",
  left: ":---",
  center: ":---:",
  right: "---:",
} satisfies Record<NonNullable<Align> | "none", string>;

/** A GFM pipe table. Each cell keeps its inline marks: bold, italic, strike, code, and links. */
export function tableToMarkdown(table: HastElement): string {
  const rows = rowsOf(table);
  const columns = columnCount(rows);

  if (columns === 0) return "";

  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  const headerRows = rows.filter((row) => row.header);
  const bodyRows = rows.filter((row) => !row.header);
  // GFM needs exactly one header row; a table without one gets an empty header.
  const header = headerRows[0] ?? { header: true, cells: [] };
  const aligns = paddedCells(header, columns).map((cell) => cell?.align ?? "none");

  return [header, ...headerRows.slice(1), ...bodyRows]
    .map((row) =>
      line(
        paddedCells(row, columns).map((cell) =>
          cell ? markdownInline(cell.children).replaceAll("\n", " ").trim() : "",
        ),
      ),
    )
    .toSpliced(1, 0, line(aligns.map((align) => MARKDOWN_RULE[align])))
    .join("\n");
}

/** RFC 4180 quoting: a field with a quote, a comma, a line break, or edge space is quoted. */
function csvField(value: string): string {
  return /[",\r\n]|^\s|\s$/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** One CSV record per row, the header first. Cell values are the text a reader sees. */
export function tableToCsv(table: HastElement): string {
  const rows = rowsOf(table);
  const columns = columnCount(rows);

  return rows
    .map((row) =>
      paddedCells(row, columns)
        .map((cell) => csvField(cell ? plainText(cell.children).trim() : ""))
        .join(","),
    )
    .join("\n");
}

// Inline styles, because a paste target drops classes. Gmail and Google Docs keep these.
const HTML_TABLE_STYLE = "border-collapse:collapse";

const HTML_CELL_STYLE = "border:1px solid #d0d7de;padding:6px 12px;vertical-align:top";

const HTML_HEADER_STYLE = `${HTML_CELL_STYLE};background-color:#f6f8fa;font-weight:600`;

function htmlCell(cell: TableCell | undefined, header: boolean): string {
  const tag = header ? "th" : "td";
  const align = cell?.align ? `;text-align:${cell.align}` : header ? ";text-align:left" : "";
  const style = `${header ? HTML_HEADER_STYLE : HTML_CELL_STYLE}${align}`;

  return `<${tag} style="${style}">${cell ? htmlInline(cell.children) : ""}</${tag}>`;
}

function htmlSection(tag: "thead" | "tbody", rows: readonly TableRow[], columns: number): string {
  if (rows.length === 0) return "";

  const body = rows
    .map(
      (row) =>
        `<tr>${paddedCells(row, columns)
          .map((cell) => htmlCell(cell, row.header))
          .join("")}</tr>`,
    )
    .join("");

  return `<${tag}>${body}</${tag}>`;
}

/**
 * A standalone `<table>` for `text/html`. A paste into Gmail, Google Docs, or a spreadsheet
 * keeps the rows, the columns, and the inline marks. The `meta` tells the target the charset.
 */
export function tableToHtml(table: HastElement): string {
  const rows = rowsOf(table);
  const columns = columnCount(rows);

  if (columns === 0) return "";

  const head = htmlSection(
    "thead",
    rows.filter((row) => row.header),
    columns,
  );

  const body = htmlSection(
    "tbody",
    rows.filter((row) => !row.header),
    columns,
  );

  return `<meta charset="utf-8"><table style="${HTML_TABLE_STYLE}">${head}${body}</table>`;
}
