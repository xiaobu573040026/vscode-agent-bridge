import * as vscode from "vscode";
import { collectDiagnostics, formatDiagnostics } from "../services/diagnostics";
import { documentOutline, references, symbolInfo, workspaceSymbols } from "../services/symbols";
import { fileInfo, findFiles, listDirectory, readFiles, searchText } from "../services/fsview";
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
        codes: {
          type: "array",
          items: { type: "string" },
          description: "只保留这些诊断码（如 [\"2322\", \"6133\"]）；不同语言服务的码格式不同。",
        },
        query: { type: "string", description: "只保留消息里含这段文字的诊断（忽略大小写）。" },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const result = await collectDiagnostics({
        filePaths: args.filePaths as string[] | undefined,
        severities: args.severities as never,
        changedOnly: args.changedOnly as boolean | undefined,
        maxResults: args.maxResults as number | undefined,
        codes: args.codes as string[] | undefined,
        query: args.query as string | undefined,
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
  {
    name: "list_directory",
    group: "sense",
    title: "列目录",
    description:
      "列出一个目录的结构（全局走 vscode.workspace.fs，远程/虚拟工作区同样可用）。" +
      "默认跳过 node_modules/.git/dist 等重目录，depth 最大 6。返回条目带 / 后缀表示目录。",
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "工作区相对或绝对路径；省略则工作区根。" },
        depth: { type: "number", description: "递归层数，1=只看当前层（默认 1，最大 6）。", default: 1 },
        maxEntries: { type: "number", description: "条目上限（默认 200，最大 4000）。", default: 200 },
        includeHeavy: { type: "boolean", description: "包含 node_modules/.git/dist 等重目录，默认 false。", default: false },
      },
      additionalProperties: false,
    },
    handler: async (args) =>
      listDirectory({
        dir: args.dir as string | undefined,
        depth: args.depth as number | undefined,
        maxEntries: args.maxEntries as number | undefined,
        includeHeavy: args.includeHeavy as boolean | undefined,
      }),
  },
  {
    name: "find_files",
    group: "sense",
    title: "按 glob 找文件",
    description:
      "按 glob 在工作区里找文件（尊重 files.exclude / search.exclude，比递归读目录快）。" +
      "默认跳过 node_modules/.git/dist/build 等重目录（要包含就传 includeHeavy:true）。" +
      "例：pattern=\"**/*.ts\"、\"src/**/*.{js,jsx}\"。只返回路径，不读内容。",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "glob 模式，默认 **/*。", default: "**/*" },
        dir: { type: "string", description: "限定搜索的子目录（工作区相对或绝对）。" },
        maxResults: { type: "number", description: "结果上限（默认 200，最大 2000）。", default: 200 },
        includeHeavy: { type: "boolean", description: "包含 node_modules/.git/dist 等重目录，默认 false。" },
      },
      additionalProperties: false,
    },
    handler: async (args) =>
      findFiles({
        pattern: args.pattern as string | undefined,
        dir: args.dir as string | undefined,
        maxResults: args.maxResults as number | undefined,
        includeHeavy: args.includeHeavy as boolean | undefined,
      }),
  },
  {
    name: "search_files",
    group: "sense",
    title: "全工作区文本搜索",
    description:
      "在文件内容里搜索文本或正则（VS Code 自己的搜索引擎），返回 文件:行:列 + 该行预览。" +
      "不读整个文件，适合'这个符号/字符串在哪儿用到'。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "要搜的文本或正则。" },
        isRegex: { type: "boolean", description: "把 query 当正则，默认 false。", default: false },
        caseSensitive: { type: "boolean", description: "区分大小写，默认 false。", default: false },
        include: { type: "string", description: "限定文件 glob，例：src/**/*.ts。" },
        maxResults: { type: "number", description: "命中上限（默认 100，最大 500）。", default: 100 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    handler: async (args) =>
      searchText({
        query: args.query as string,
        isRegex: args.isRegex as boolean | undefined,
        caseSensitive: args.caseSensitive as boolean | undefined,
        include: args.include as string | undefined,
        maxResults: args.maxResults as number | undefined,
      }),
  },
  {
    name: "get_file_info",
    group: "sense",
    title: "文件元信息",
    description:
      "一个路径是否存在、是文件还是目录、大小、行数、语言 id、是否在编辑器里未保存（dirty）、mtime。" +
      "在决定'要不要读'之前先看它，比直接读大文件便宜。",
    inputSchema: {
      type: "object",
      properties: { file: { type: "string", description: "文件或目录路径。" } },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) => fileInfo(args.file as string),
  },
  {
    name: "read_files",
    group: "sense",
    title: "一次读多个文件（带行区间与字符预算）",
    description:
      "一次读多个文件或文件片段：每个条目可给 startLine/endLine/maxChars，整次调用还有总字符预算（默认 6 万）。" +
      "读的是编辑器里的文档内容（未保存的修改也会读到）。超预算会明确标 truncated，用行区间继续读而不是重读整文件。",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          description: "要读的文件，最多 32 个。",
          items: {
            type: "object",
            properties: {
              file: { type: "string" },
              startLine: { type: "number", description: "起始行，1 起。" },
              endLine: { type: "number", description: "结束行（含），默认到文件末尾。" },
              maxChars: { type: "number", description: "该文件的字符上限。" },
            },
            required: ["file"],
            additionalProperties: false,
          },
        },
        maxTotalChars: { type: "number", description: "本次调用总字符上限（默认 60000）。", default: 60000 },
      },
      required: ["files"],
      additionalProperties: false,
    },
    handler: async (args) =>
      readFiles(args.files as never, (args.maxTotalChars as number) ?? 60000),
  },
];
