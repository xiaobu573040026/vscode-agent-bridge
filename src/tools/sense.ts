import * as vscode from "vscode";
import { collectDiagnostics, formatDiagnostics } from "../services/diagnostics";
import { callHierarchy, documentLinks, documentOutline, references, renameSymbol, signatureHelp, symbolDocumentation, symbolInfo, workspaceSymbols } from "../services/symbols";
import { fileInfo, findFiles, listDirectory, readFiles, searchText } from "../services/fsview";
import { resolveSymbol, symbolsAtLine } from "../services/symboledit";
import { gitBlame, gitConflicts, gitDiff, gitStatus } from "../services/git";
import { activeFolder, relPath, resolveFileUri } from "../services/workspace";
import { pipePath } from "../transport/pipe-name";
import type { ToolDefinition } from "../core/types";
import { resetUsage, usageSnapshot } from "../core/usage";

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
        kind: {
          type: "string",
          description: "只保留某种符号类型（VS Code SymbolKind 名，如 Class / Interface / Function / Method / Property）。",
        },
        maxResults: { type: "number", default: 50 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const hits = await workspaceSymbols(
        args.query as string,
        (args.maxResults as number) ?? 50,
        (args.kind as string | undefined) || undefined,
      );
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
  {
    name: "get_diagnostics_for_symbol",
    group: "sense",
    title: "按符号取诊断",
    description:
      "把诊断按符号聚合：给出文件与该符号（或某一行）的声明范围，只返回落在该范围内的诊断。" +
      "定位\"这个函数为什么全是红波浪线\"时，比整文件诊断少几十条噪声。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "文件路径。" },
        symbol: { type: "string", description: "符号路径，如 \"Class.method\"；与 line 二选一。" },
        line: { type: "number", description: "行号（1 起）；不给 symbol 时按此行找最内层符号。" },
        occurrence: { type: "number", description: "同名符号有多个时指定第几个（从 0 起）。" },
        severities: {
          type: "array",
          items: { type: "string", enum: ["error", "warning", "information", "hint"] },
        },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const file = args.file as string;
      let spans;
      if (args.symbol !== undefined) {
        const target = await resolveSymbol(file, args.symbol as string, args.occurrence as number | undefined);
        spans = [target.span];
      } else if (args.line !== undefined) {
        spans = await symbolsAtLine(file, args.line as number);
        if (!spans.length) throw new Error("第 " + args.line + " 行不在任何符号范围内");
        spans = [spans[0]];
      } else {
        throw new Error("需要 symbol 或 line 之一");
      }
      const span = spans[0]!;
      const result = await collectDiagnostics({
        filePaths: [file],
        severities: args.severities as never,
        maxResults: 5000,
      });
      const inside = result.items.filter((d) => d.line >= span.startLine && d.endLine <= span.endLine);
      return {
        file: relPath(resolveFileUri(file)),
        symbol: span,
        count: inside.length,
        fileTotal: result.totalFound,
        diagnostics: inside.map((d) => ({
          line: d.line,
          column: d.column,
          severity: d.severity,
          code: d.code,
          message: d.message,
        })),
        note: inside.length
          ? undefined
          : "该符号范围内没有诊断。若预期有：文件可能未在编辑器打开（语言服务不会为其计算诊断），或该语言服务未启动。",
      };
    },
  },
  {
    name: "restart_language_server",
    group: "sense",
    title: "重启语言服务",
    description:
      "重启某个语言服务（默认按活动文件的语言猜）。改了 tsconfig/依赖/生成类型后语言服务会缓存旧状态，" +
      "重启比继续读旧诊断可靠。可选 languageId 指定语言（typescript/javascript/python/java/...）；" +
      "没有已知命令时返回候选命令清单，由调用方决定。",
    dangerous: false,
    inputSchema: {
      type: "object",
      properties: {
        languageId: { type: "string", description: "语言 id，如 typescript；省略则用活动编辑器语言。" },
        command: { type: "string", description: "直接指定要执行的命令（跳过发现）。" },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const known: Record<string, string> = {
        typescript: "typescript.restartTsServer",
        javascript: "typescript.restartTsServer",
      };
      const wanted = (args.languageId as string | undefined) ?? vscode.window.activeTextEditor?.document.languageId;
      let command = args.command as string | undefined;
      if (!command && wanted && known[wanted]) command = known[wanted];
      if (!command) {
        const all = await vscode.commands.getCommands(true);
        const candidates = all.filter((c) => /restart/i.test(c) && /(server|language|ts|ls)/i.test(c)).slice(0, 30);
        if (!candidates.length) {
          throw new Error("找不到可用的重启语言服务命令（languageId=" + (wanted ?? "unknown") + "）");
        }
        return {
          restarted: false,
          languageId: wanted,
          reason: "该语言没有已知的重启命令；请从 candidates 里挑一个用 command 参数再调一次",
          candidates,
        };
      }
      await vscode.commands.executeCommand(command);
      return { restarted: true, languageId: wanted, command };
    },
  },
  {
    name: "get_git_diff",
    group: "sense",
    title: "git diff",
    description:
      "取 diff 补丁文本（默认未暂存；staged=true 取已暂存）。底层是 git CLI（rev-parse 定位仓库 → diff --relative），" +
      "所以能覆盖 VS Code 内置 git 扩展看不到的嵌套仓库（扩展只认工作区根那一层）；" +
      "给 file 时只看该文件，不给时扫候选仓库并返回 {repos:[...]}。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "只取这个文件；省略时扫候选仓库（深度 ≤2），回 {repos:[...]}。" },
        staged: { type: "boolean", description: "true 取已暂存（index vs HEAD）。", default: false },
        maxChars: { type: "number", description: "补丁字符上限（默认 20000）。", default: 20000 },
      },
      additionalProperties: false,
    },
    handler: async (args) =>
      gitDiff({
        file: args.file as string | undefined,
        staged: args.staged as boolean | undefined,
        maxChars: args.maxChars as number | undefined,
      }),
  },
  {
    name: "get_blame",
    group: "sense",
    title: "git blame",
    description:
      "逐行的提交、作者与日期（--line-porcelain，输出与语言环境无关）。默认前 200 行；" +
      "看\"这段为什么长这样\"时先 blame 再决定问谁。文件有未保存改动会直接拒绝（blame 只能看到磁盘内容）。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        startLine: { type: "number", description: "起始行（1 起，默认 1）。" },
        endLine: { type: "number", description: "结束行（含），默认 startLine + 199。" },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) =>
      gitBlame({
        file: args.file as string,
        startLine: args.startLine as number | undefined,
        endLine: args.endLine as number | undefined,
      }),
  },
  {
    name: "list_conflicts",
    group: "sense",
    title: "列出合并冲突",
    description: "列出当前仓库里处于合并冲突状态的文件（工作区与暂存区两处都看）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => gitConflicts(),
  },
  {
    name: "get_symbol_documentation",
    group: "sense",
    title: "符号文档与定义",
    description:
      "返回某位置的 hover 文档（类型签名、JSDoc）以及它的定义/类型定义位置。" +
      "位置可给 line（1 起，列取该行首个非空白字符），也可给 symbol 名由工具自己定位（支持 Class.member）。" +
      "用来回答「这个函数/类型是什么、签名对不对、在哪定义」，不必读整个文件。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        line: { type: "number", description: "行号（1 起）。与 symbol 二选一。" },
        symbol: { type: "string", description: "符号名（支持 Class.member）。给了就用它定位，忽略 line。" },
        occurrence: { type: "number", description: "symbol 有多个同名候选时取第几个（0 起）。" },
        maxChars: { type: "number", description: "每条 hover 文本的字符上限，默认 4000。" },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const file = args.file as string;
      let line = args.line as number | undefined;
      let character: number | undefined;
      if (args.symbol) {
        const name = args.symbol as string;
        const target = await resolveSymbol(file, name, args.occurrence as number | undefined);
        // Hover only answers on the identifier itself: the declaration range starts at
        // column 0, where the token is `export` and every provider returns nothing.
        const startLine = target.range.start.line;
        const text = target.document.lineAt(startLine).text;
        const identifier = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : name;
        const at = text.indexOf(identifier);
        line = startLine + 1;
        character = at >= 0 ? at : Math.max(0, text.search(/\S/));
      }
      if (!line) throw new Error("需要 line 或 symbol 之一来定位符号位置");
      return symbolDocumentation({ file, line, character, maxChars: args.maxChars as number | undefined });
    },
  },
  {
    name: "get_changed_files",
    group: "sense",
    title: "列出改动文件",
    description:
      "按状态列出改动（staged / modified / untracked / deleted / renamed / conflicted），并给出每种状态的计数。" +
      "直接读 git，不依赖终端，因此不会被 shell 集成卡住。" +
      "工作区根本身不是仓库时（一个目录里放好几个 checkout）会自动扫描工作区内的仓库；也可以用 repo 指定一个。",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "仓库路径（工作区相对或绝对）。省略则扫描工作区内的仓库。" },
        maxEntries: { type: "number", description: "每个仓库最多返回多少条明细，默认 200，上限 2000。" },
      },
      additionalProperties: false,
    },
    handler: async (args) =>
      gitStatus({ repo: args.repo as string | undefined, maxEntries: args.maxEntries as number | undefined }),
  },
  {
    name: "get_call_hierarchy",
    title: "调用层级",
    description: "谁调用这个符号（incoming）或它调用了谁（outgoing），跨文件结构化返回，比文本搜索可靠。",
    group: "sense",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "文件路径（工作区相对或绝对）。" },
        symbol: { type: "string", description: "符号名，如 gitStatus 或 Class.method；与 line 二选一。" },
        occurrence: { type: "number", description: "同名符号取第几个（0 起）。" },
        line: { type: "number", description: "行号（1 起）；不给 symbol 时用。" },
        character: { type: "number", description: "列号（1 起）；省略则跳过声明关键字。" },
        direction: { type: "string", enum: ["incoming", "outgoing"], description: "incoming=谁调用它，outgoing=它调用谁。默认 incoming。" },
        maxResults: { type: "number", description: "最多返回多少条调用边，默认 50，上限 200。" },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) =>
      callHierarchy({
        file: args.file as string,
        symbol: args.symbol as string | undefined,
        occurrence: args.occurrence as number | undefined,
        line: args.line as number | undefined,
        character: args.character as number | undefined,
        direction: (args.direction as "incoming" | "outgoing" | undefined) ?? "incoming",
        maxResults: args.maxResults as number | undefined,
      }),
  },
  {
    name: "get_signature_help",
    title: "参数提示",
    description: "光标处调用的参数列表：签名、参数名、当前参数位置。写代码时不用猜参数顺序。",
    group: "sense",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "文件路径（工作区相对或绝对）。" },
        symbol: { type: "string", description: "符号名；给 symbol 时定位到声明首行（通常还得配 line 落在调用处）。" },
        occurrence: { type: "number", description: "同名符号取第几个（0 起）。" },
        line: { type: "number", description: "行号（1 起），应落在调用括号内。" },
        character: { type: "number", description: "列号（1 起）；省略则跳过声明关键字。" },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) =>
      signatureHelp({
        file: args.file as string,
        symbol: args.symbol as string | undefined,
        occurrence: args.occurrence as number | undefined,
        line: args.line as number | undefined,
        character: args.character as number | undefined,
      }),
  },
  {
    name: "get_document_links",
    title: "文件内链接",
    description: "文件里所有可跳转的链接（import 说明符、语言服务认识的 URL），带解析目标。",
    group: "sense",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "文件路径（工作区相对或绝对）。" },
        maxResults: { type: "number", description: "最多返回多少条，默认 100，上限 500。" },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) =>
      documentLinks({ file: args.file as string, maxResults: args.maxResults as number | undefined }),
  },
  {
    name: "workspace_symbols",
    group: "sense",
    title: "全工作区符号检索",
    description:
      "按名字在整工作区检索符号（即 VS Code Ctrl+T 的索引），返回 文件:行:列 与符号类型。" +
      "不知道某个类/函数在哪个文件时用它，不必先猜目录。" +
      "provider 的 query 只匹配名字、不认类型，所以 kind 是在返回结果上过滤的，过滤后的条数才是真实条数。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "符号名或片段。" },
        kind: { type: "string", description: "只保留某类型：Class / Interface / Function / Method / Property 等。" },
        maxResults: { type: "number", description: "最多返回多少条，默认 50，上限 200。" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const query = args.query as string;
      const maxResults = args.maxResults as number | undefined;
      const kind = args.kind as string | undefined;
      let hits = await workspaceSymbols(query, maxResults, kind);
      if (!hits.length) {
        // 语言服务按需初始化：窗口刚开、一个源码文件都没打开过时工作区符号索引是空的。
        // 打开 src 下的一个源文件把项目加载起来，等索引建好再重试（最多 3 次）。
        const woke = await vscode.workspace.findFiles(
          "**/src/**/*.{ts,tsx,js,jsx,py,go,rs}",
          "**/{node_modules,.git,dist,out,build,target}/**",
          1,
        );
        if (woke.length) {
          await vscode.workspace.openTextDocument(woke[0]);
          for (let attempt = 0; attempt < 3 && hits.length === 0; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 700));
            hits = await workspaceSymbols(query, maxResults, kind);
          }
        }
      }
      return hits;
    },
  },
  {
    name: "get_usage_stats",
    group: "sense",
    title: "工具调用统计",
    description:
      "返回本会话（扩展激活以来）每个 vsab 工具被调用过多少次，按次数降序。" +
      "用来回答「agent 到底有没有在用这些工具」：次数为 0 的常用工具说明那条工作走了 bash/python/OPS。" +
      "reset=true 先清零再返回，便于从此刻起观察。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "返回的工具种类上限（默认 50）。", default: 50 },
        reset: { type: "boolean", description: "先清零再返回。", default: false },
      },
    },
    handler: async (args) => {
      if (args.reset) resetUsage();
      return usageSnapshot(typeof args.limit === "number" ? args.limit : undefined);
    },
  },
];
