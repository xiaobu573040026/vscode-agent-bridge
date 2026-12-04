import * as vscode from "vscode";
import { collectDiagnostics, formatDiagnostics } from "../services/diagnostics";
import { documentOutline, references, symbolInfo, workspaceSymbols } from "../services/symbols";
import { activeFolder, relPath } from "../services/workspace";
import { pipePath } from "../transport/pipe-name";
import type { ToolDefinition } from "../core/types";

export const senseTools: ToolDefinition[] = [
  {
    name: "get_diagnostics",
    group: "sense",
    title: "Get diagnostics",
    description:
      "Return the language-server diagnostics VS Code already computed (errors, warnings, hints) without running a build. " +
      "Much faster than invoking tsc/eslint. Use changedOnly=true to scan only git-modified files.",
    inputSchema: {
      type: "object",
      properties: {
        filePaths: { type: "array", items: { type: "string" }, description: "Workspace-relative or absolute file paths. Omit to scan the whole workspace." },
        severities: {
          type: "array",
          items: { type: "string", enum: ["error", "warning", "information", "hint"] },
          description: "Severity filter, default all.",
        },
        changedOnly: { type: "boolean", description: "Only scan files reported by git status.", default: false },
        maxResults: { type: "number", description: "Cap on returned items (default 300).", default: 300 },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const result = await collectDiagnostics({
        filePaths: args.filePaths as string[] | undefined,
        severities: args.severities as never,
        changedOnly: args.changedOnly as boolean | undefined,
        maxResults: args.maxResults as number | undefined,
      });
      return formatDiagnostics(result);
    },
  },
  {
    name: "get_symbol_info",
    group: "sense",
    title: "Get symbol info",
    description:
      "Resolve a symbol at a position: definition, type definition, implementations, references, hover docs and signature. " +
      "Returns compact file:line:col hits instead of whole files, which keeps agent context small.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "File path (workspace-relative or absolute)." },
        line: { type: "number", description: "1-based line number.", default: 1 },
        character: { type: "number", description: "1-based column number.", default: 1 },
        kinds: {
          type: "array",
          items: { type: "string", enum: ["definition", "typeDefinition", "implementation", "references", "hover", "signature"] },
          description: "What to resolve. Default: definition, typeDefinition, hover.",
        },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) =>
      symbolInfo({
        file: args.file as string,
        line: (args.line as number) ?? 1,
        character: (args.character as number) ?? 1,
        kinds: args.kinds as never,
      }),
  },
  {
    name: "get_references",
    group: "sense",
    title: "Find references",
    description: "Find all references to the symbol at a position across the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        line: { type: "number", default: 1 },
        character: { type: "number", default: 1 },
        includeDeclaration: { type: "boolean", default: true },
        maxResults: { type: "number", default: 100 },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) =>
      references({
        file: args.file as string,
        line: (args.line as number) ?? 1,
        character: (args.character as number) ?? 1,
        includeDeclaration: args.includeDeclaration as boolean | undefined,
        maxResults: args.maxResults as number | undefined,
      }),
  },
  {
    name: "workspace_outline",
    group: "sense",
    title: "Document outline",
    description: "Structured outline (classes, functions, fields) of one file. Cheaper than reading the file when you only need structure.",
    inputSchema: {
      type: "object",
      properties: { file: { type: "string", description: "File path." } },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) => documentOutline(args.file as string),
  },
  {
    name: "search_symbols",
    group: "sense",
    title: "Search workspace symbols",
    description: "Workspace-wide symbol search (the Ctrl+T index). Use it to locate a definition by name without knowing the file.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Symbol name or fragment." },
        maxResults: { type: "number", default: 50 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const hits = await workspaceSymbols(args.query as string, (args.maxResults as number) ?? 50);
      return { count: hits.length, hits };
    },
  },
  {
    name: "list_workspaces",
    group: "sense",
    title: "List VS Code workspaces",
    description:
      "List the VS Code windows this extension is running in, with the exact channel (named pipe / socket) to connect to. " +
      "Use it to verify that an agent is talking to the window you think it is.",
    global: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      return {
        processId: process.pid,
        vscodeVersion: vscode.version,
        folders: folders.map((f) => ({
          name: f.name,
          uri: f.uri.toString(),
          fsPath: f.uri.fsPath,
          channel: pipePath(f.uri.fsPath),
        })),
        active: activeFolder() ? relPath(activeFolder()!.uri) : null,
      };
    },
  },
];
