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
    title: "获取诊断",
    description:
      "返回 VS Code 语言服务已经算好的诊断（错误、警告、提示），不必跑一次构建，比调用 tsc/eslint 快得多。" +
      "changedOnly=true 只扫描 git 修改过的文件。",
    inputSchema: {
      type: "object",
      properties: {
        filePaths: { type: "array", items: { type: "string" }, description: "工作区相对路径或绝对路径。省略则扫描整个工作区。" },
        severities: {
          type: "array",
          items: { type: "string", enum: ["error", "warning", "information", "hint"] },
          description: "严重级别过滤，默认全部。",
        },
        changedOnly: { type: "boolean", description: "只扫描 git status 报告的文件。", default: false },
        maxResults: { type: "number", description: "返回条目上限（默认 300）。", default: 300 },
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
    title: "语义位置信息",
    description:
      "解析某个位置的符号：定义、类型定义、实现、引用、悬停文档与签名。" +
      "返回紧凑的 文件:行:列 命中，而不是整个文件，以节省智能体上下文。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "文件路径（工作区相对或绝对）。" },
        line: { type: "number", description: "行号，从 1 开始。", default: 1 },
        character: { type: "number", description: "列号，从 1 开始。", default: 1 },
        kinds: {
          type: "array",
          items: { type: "string", enum: ["definition", "typeDefinition", "implementation", "references", "hover", "signature"] },
          description: "要解析哪几类信息。默认 definition、typeDefinition、hover。",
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
    title: "查找引用",
    description: "在整个工作区查找某个位置符号的所有引用。",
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
    title: "文件大纲",
    description: "一个文件的结构化大纲（类、函数、字段）。只需要看结构时比重读整个文件便宜。",
    inputSchema: {
      type: "object",
      properties: { file: { type: "string", description: "文件路径。" } },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) => documentOutline(args.file as string),
  },
  {
    name: "search_symbols",
    group: "sense",
    title: "搜索工作区符号",
    description: "全工作区符号检索（即 Ctrl+T 的索引）。不知道文件在哪时，用它按名字定位定义。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "符号名或片段。" },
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
    title: "列出 VS Code 窗口",
    description:
      "列出本扩展正在运行的 VS Code 窗口，以及每个窗口确切的连接通道（命名管道 / socket）。" +
      "用它核对智能体连的是不是你以为的那个窗口。",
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
