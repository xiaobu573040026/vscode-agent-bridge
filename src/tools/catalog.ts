import { allTools } from "./index";
import type { CatalogEntry } from "./catalog-shape";

/**
 * Live view of the tool surface, built from the real registry.
 *
 * The CLI cannot import this (it would drag `vscode` and the whole service layer
 * into a standalone script), so esbuild bundles this module against the vscode
 * mock once per build and inlines the JSON as a constant. The CLI's offline
 * fallback therefore cannot drift from what the extension actually serves.
 */
export function toolCatalog(): CatalogEntry[] {
  return allTools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    group: tool.group,
    dangerous: tool.dangerous === true,
    inputSchema: { ...tool.inputSchema, type: "object" as const },
  }));
}

export type { CatalogEntry };
export { catalogToolsList, DEFAULT_GROUP_ON, TOOL_GROUPS, parseGroups } from "./catalog-shape";
