import type { JsonSchema, ToolGroup } from "../core/types";

/**
 * Metadata-only tool shapes, deliberately dependency-free.
 *
 * `tools/catalog.ts` imports every handler (and therefore `vscode`), while the
 * CLI must stay a small standalone script. Both sides share these declarations
 * so the offline fallback and the real registry can never disagree on shape.
 */
export interface CatalogEntry {
  name: string;
  title: string;
  description: string;
  group: ToolGroup;
  dangerous: boolean;
  inputSchema: JsonSchema & { type: "object" };
}

/** Mirrors the extension default: collaborate is opt-in. */
export const DEFAULT_GROUP_ON: Record<ToolGroup, boolean> = {
  sense: true,
  edit: true,
  run: true,
  collaborate: false,
};

export const TOOL_GROUPS: ToolGroup[] = ["sense", "edit", "run", "collaborate"];

/** Same shape as the extension's tools/list, so a client cannot tell them apart. */
export function catalogToolsList(entries: CatalogEntry[], groups?: ToolGroup[]): Array<Record<string, unknown>> {
  const enabled = (group: ToolGroup) => (groups ? groups.includes(group) : DEFAULT_GROUP_ON[group]);
  return entries
    .filter((entry) => enabled(entry.group))
    .map((entry) => ({
      name: entry.name,
      title: entry.title,
      description: entry.description,
      inputSchema: entry.inputSchema,
    }));
}

/** Parse "--groups sense,edit" and reject anything that is not a real group. */
export function parseGroups(raw: string): ToolGroup[] {
  const out: ToolGroup[] = [];
  for (const part of raw.split(",")) {
    const name = part.trim();
    if (!name) continue;
    if (!TOOL_GROUPS.includes(name as ToolGroup)) {
      throw new Error("unknown tool group: " + name + " (expected " + TOOL_GROUPS.join(", ") + ")");
    }
    if (!out.includes(name as ToolGroup)) out.push(name as ToolGroup);
  }
  return out;
}
