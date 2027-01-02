import type { MergedToolName, ToolName } from "@alfred/contracts";
import {
  Blocks,
  Bookmark,
  Brain,
  CircleCheckBig,
  CirclePlay,
  Clock,
  Eraser,
  Fan,
  FilePen,
  FilePlus,
  FileText,
  Globe,
  Library,
  Link,
  ListChecks,
  ListPlus,
  ListTodo,
  MessageCircleQuestionMark,
  MessagesSquare,
  Notebook,
  NotebookPen,
  PencilLine,
  Plug,
  Radar,
  ScanText,
  SquarePen,
  Telescope,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { cn } from "~/lib/utils";

/**
 * Glyphs for `system.*` and `mcp.*` tools, which have no logo, so brandless rows look different.
 * The same glyph pulses in flight (a CSS class; see {@link RunningToolIcon}).
 */
const BRANDLESS_TOOL_ICONS = {
  // The tool ladder.
  "system.search_tools": Telescope,
  "system.load_tool": Blocks,
  "alfred.run.now": Clock,

  // Workflows.
  "alfred.workflows.draft": Workflow,
  "alfred.workflows.recheck": Workflow,
  "alfred.workflows.activate": CirclePlay,

  // Delegation.
  "alfred.run.agents.spawn": Fan,
  "alfred.run.ask": MessageCircleQuestionMark,

  // What Alfred knows about the user.
  "system.read_user_context": ScanText,
  "alfred.notes.find": Brain,
  "alfred.notes.get": Brain,
  "alfred.notes.list": Brain,
  "alfred.things.match": Brain,
  "alfred.things.kinds": Brain,
  "alfred.things.list": Brain,
  "alfred.things.get": Brain,
  "alfred.run.scratch.read": Notebook,
  "alfred.run.result": Notebook,
  "alfred.run.scratch.write": NotebookPen,
  "alfred.run.scratch.promote": Bookmark,
  "alfred.instructions.save": Brain,
  "alfred.instructions.list": ListChecks,
  "alfred.instructions.retire": Eraser,
  "alfred.instructions.edit": PencilLine,
  "alfred.todos.list": ListTodo,
  "alfred.todos.dismiss": CircleCheckBig,
  "alfred.todos.suggest": SquarePen,
  "alfred.record.get": MessagesSquare,

  // Globe is the live web; radar is the search of what came in. Keep them distinct: different sources.
  "integrations.web.search": Globe,
  "integrations.web.fetch": Link,
  "alfred.record.find": Radar,

  // Artifacts.
  "alfred.artifacts.create": FileText,
  "alfred.artifacts.append": ListPlus,
  "alfred.artifacts.update": FilePen,

  // MCP servers carry no registry logo.
  "mcp.call": Plug,
  "mcp.list_tools": Plug,
} satisfies Partial<Record<ToolName, LucideIcon>>;

/** The icons of the merged tools, for a call from before the merge (run-surface.md decision 26). */
const MERGED_TOOL_ICONS = {
  "system.read_chat_history": MessagesSquare,
  "system.corpus_search": Library,
  "system.search_context": Radar,
  "system.append_artifact_page": FilePlus,
  "system.append_artifact_section": ListPlus,
} satisfies Record<MergedToolName, LucideIcon>;

const ICON_BY_TOOL_NAME: ReadonlyMap<string, LucideIcon> = new Map([
  ...Object.entries(BRANDLESS_TOOL_ICONS),
  ...Object.entries(MERGED_TOOL_ICONS),
]);

/** `undefined` for an unregistered name, which keeps the generic fallback. */
export function brandlessToolIcon(
  toolName: ToolName | MergedToolName | undefined,
): LucideIcon | undefined {
  return toolName === undefined ? undefined : ICON_BY_TOOL_NAME.get(toolName);
}

/** Pulses while `running`. CSS, so the global reduced-motion block can stop it. */
export function RunningToolIcon({
  icon: Icon,
  running,
  size = 13,
}: {
  icon: LucideIcon;
  running: boolean;
  size?: number | undefined;
}) {
  return (
    <Icon
      size={size}
      className={cn("tool-animated-icon", running && "tool-animated-icon--running")}
    />
  );
}
