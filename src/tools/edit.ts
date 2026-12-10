import * as vscode from "vscode";
import { buildWorkspaceEdit, diskChangedOutside, diskDrift, formatDocument, prepareEdits, revertFile, reviewEdit, staleEdits } from "../services/edit";
import type { PreparedEdit } from "../services/edit";
import { codeActions } from "../services/codeactions";
import { createFile, renameFile } from "../services/files";
import { openFiles } from "../services/nav";
import { renameSymbol } from "../services/symbols";
import { insertAroundSymbol, replaceSymbolBody, resolveSymbol } from "../services/symboledit";
import { gitStage } from "../services/git";
import { relPath, resolveFileUri } from "../services/workspace";
import type { ToolDefinition } from "../core/types";

/** Upper bound for one read_file_range response, so a frame can never be huge. */
// Kept in step with the registry result budget (40000 chars): a single read that
// returns more than the budget would be replaced wholesale by the truncation
// object, so the read caps itself first and keeps the content.
const MAX_READ_BYTES = 36000;

/** Write each prepared file to disk and report what actually landed. */
async function savePrepared(prepared: PreparedEdit[]): Promise<{ savedFiles: string[]; saveErrors: string[] }> {
  const savedFiles: string[] = [];
  const saveErrors: string[] = [];
  for (const item of prepared) {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === item.uri.fsPath);
    let saved = false;
    if (doc && doc.isDirty) {
      try {
        saved = await doc.save();
      } catch (err) {
        saveErrors.push(item.label + ": " + (err as Error).message);
      }
    }
    if (!saved) {
      try {
        await vscode.workspace.fs.writeFile(item.uri, Buffer.from(item.after, "utf8"));
        saved = true;
      } catch (err) {
        saveErrors.push(item.label + ": " + (err as Error).message);
      }
    }
    if (saved) savedFiles.push(item.label);
  }
  return { savedFiles, saveErrors };
}

export const editTools: ToolDefinition[] = [
  {
    name: "propose_edit",
    group: "edit",
    title: "提议修改（人工确认）",
    description:
      "只有人点了接受才真正改动文件：扩展会打开 VS Code diff 展示拟改内容并等待确认。" +
      "任何非微不足道的改动都优先用它，而不是 apply_edit。每条 edit 规格是 {file, newContent}、{file, oldText, newText} 或 {file, startLine, endLine, newText}。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        edits: {
          type: "array",
          description: "一起应用的修改规格列表。",
          items: {
            type: "object",
            properties: {
              file: { type: "string" },
              newContent: { type: "string" },
              oldText: { type: "string" },
              newText: { type: "string" },
              startLine: { type: "number" },
              endLine: { type: "number" },
            },
            required: ["file"],
            additionalProperties: false,
          },
        },
        timeoutMs: { type: "number", description: "等待人工确认的毫秒数（默认 120000）。", default: 120000 },
      },
      required: ["edits"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const prepared = await prepareEdits(args.edits as never);
      if (!prepared.length) return { applied: false, message: "no effective change (content identical)" };
      const decision = await reviewEdit(prepared, (args.timeoutMs as number) ?? 120000);
      if (!decision.accepted) {
        ctx.log("propose_edit rejected: " + (decision.reason ?? "unknown"));
        return { applied: false, reason: decision.reason ?? "rejected", files: prepared.map((p) => p.label) };
      }
      // staleEdits() covers open buffers; diskDrift() covers files nobody has open.
      const stale = [...staleEdits(prepared), ...(await diskDrift(prepared))];
      if (stale.length) {
        ctx.log("propose_edit aborted, edited during review: " + stale.join(", "));
        return { applied: false, reason: "diff 打开期间文件又被改过，本次修改未应用。请重新读取后再试。", files: stale };
      }
      if (ctx.signal?.aborted) return { applied: false, reason: "cancelled before the diff was applied" };
      const ok = await vscode.workspace.applyEdit(buildWorkspaceEdit(prepared));
      const save = ok ? await savePrepared(prepared) : { savedFiles: [] as string[], saveErrors: [] as string[] };
      return {
        applied: ok,
        saved: ok && save.savedFiles.length === prepared.length,
        files: prepared.map((p) => p.label),
        savedFiles: save.savedFiles,
        saveErrors: save.saveErrors,
      };
    },
  },
  {
    name: "apply_edit",
    group: "edit",
    title: "直接应用修改",
    description:
      "不经 diff 预览直接写盘。受 vsab.security.approvalMode 约束。edit 规格格式与 propose_edit 相同。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              file: { type: "string" },
              newContent: { type: "string" },
              oldText: { type: "string" },
              newText: { type: "string" },
              startLine: { type: "number" },
              endLine: { type: "number" },
            },
            required: ["file"],
            additionalProperties: false,
          },
        },
        save: { type: "boolean", default: true },
      },
      required: ["edits"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const prepared = await prepareEdits(args.edits as never);
      if (!prepared.length) return { applied: false, message: "no effective change" };
      const stale = [...staleEdits(prepared), ...(await diskDrift(prepared))];
      if (stale.length) return { applied: false, reason: "补丁构建后文件又被改过（磁盘或编辑器内），本次未写入。请重新读取后再试。", files: stale };
      if (ctx.signal?.aborted) return { applied: false, reason: "cancelled before the patch was written" };
      const ok = await vscode.workspace.applyEdit(buildWorkspaceEdit(prepared));
      const save = ok && args.save !== false ? await savePrepared(prepared) : { savedFiles: [] as string[], saveErrors: [] as string[] };
      const savedFiles = save.savedFiles;
      const saveErrors = save.saveErrors;
      ctx.log("apply_edit " + (ok ? "ok" : "failed") + " files=" + prepared.length + " saved=" + savedFiles.length);
      return {
        applied: ok,
        saved: savedFiles.length === prepared.length,
        files: prepared.map((p) => p.label),
        savedFiles,
        saveErrors,
      };
    },
  },
  {
    name: "revert_file",
    group: "edit",
    title: "丢弃缓冲并重载磁盘",
    description:
      "让编辑器丢掉内存缓冲、重新读磁盘。别的工具在编辑器外改了文件时，编辑器不会自动重载，" +
      "此时 read_file_range 返回的是旧内容；先调用它再读，才能拿到真实文件。编辑器里有未保存改动时默认拒绝（传 force: true 才丢弃）。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        force: { type: "boolean", default: false, description: "为 true 时丢弃未保存的缓冲改动。" },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) => revertFile(args.file as string, args.force === true),
  },
  {
    name: "rename_symbol",
    group: "edit",
    title: "重命名符号",
    description:
      "由 LSP 驱动的全工作区重命名，连 import 一起改。\n" +
      "最省事的给法：file + symbol + newName —— 工具自己定位声明处的标识符（支持 Class.member），不用自己算列。\n" +
      "也可以直接给 line/character 让位置正好落在符号上。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        symbol: { type: "string", description: "符号名（支持 Class.member）。给了就自动定位，忽略 line/character。" },
        occurrence: { type: "number", description: "同名符号有多个时取第几个（0 起）。" },
        line: { type: "number", default: 1 },
        character: { type: "number", default: 1 },
        newName: { type: "string" },
      },
      required: ["file", "newName"],
      additionalProperties: false,
    },
    handler: async (args) => {
      let line = (args.line as number) ?? 1;
      let character = (args.character as number) ?? 1;
      const symbol = args.symbol as string | undefined;
      if (symbol) {
        // Span.startLine 已经是 1 起的行号；lineAt() 要 0 起，两步不能混。
        const target = await resolveSymbol(args.file as string, symbol, args.occurrence as number | undefined);
        line = target.span.startLine;
        const zeroLine = Math.max(0, target.span.startLine - 1);
        const text = target.document.lineAt(zeroLine).text;
        const ident = symbol.split(".").pop() ?? target.span.name;
        const idx = text.indexOf(ident);
        character = (idx >= 0 ? idx : 0) + 1;
      }
      return renameSymbol({
        file: args.file as string,
        line,
        character,
        newName: args.newName as string,
      });
    },
  },
  {
    name: "open_files",
    group: "edit",
    title: "打开文件",
    description: "在编辑器里打开文件（可指定位置），让人看到智能体正在处理什么。",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          items: {
            type: "object",
            properties: { file: { type: "string" }, line: { type: "number" }, character: { type: "number" } },
            required: ["file"],
            additionalProperties: false,
          },
        },
        preview: { type: "boolean", default: false },
        focus: { type: "boolean", default: true },
      },
      required: ["files"],
      additionalProperties: false,
    },
    handler: async (args) => openFiles(args as never),
  },
  {
    name: "format_document",
    group: "edit",
    title: "格式化文件",
    description: "对某个文件（或当前活动编辑器）运行已配置的格式化器。",
    inputSchema: {
      type: "object",
      properties: { file: { type: "string" } },
      additionalProperties: false,
    },
    handler: async (args) => formatDocument(args.file as string | undefined),
  },
  {
    name: "read_file_range",
    group: "edit",
    title: "读取文件片段",
    description:
      "按编辑器所见读取文件的若干行（包含未保存的缓冲区内容）。文件可能是脏的时候，优先用它而不是 shell cat。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        startLine: { type: "integer", minimum: 1, default: 1 },
        endLine: { type: "integer", minimum: 1, description: "含首含尾。默认到 startLine + 199。" },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const uri = resolveFileUri(args.file as string);
      const doc = await vscode.workspace.openTextDocument(uri);
      const diskChanged = await diskChangedOutside(uri, doc);
      const start = Math.max(1, (args.startLine as number) ?? 1);
      const end = Math.min(doc.lineCount, (args.endLine as number) ?? start + 199);
      const lines: string[] = [];
      let bytes = 0;
      let last = start - 1;
      for (let i = start; i <= end; i++) {
        const line = i + "\t" + doc.lineAt(i - 1).text;
        const size = Buffer.byteLength(line) + 1;
        // An unbounded response broke the whole pipe: 9MB in one frame tripped
        // the write-buffer guard and dropped the connection for every client.
        if (bytes + size > MAX_READ_BYTES) break;
        lines.push(line);
        bytes += size;
        last = i;
      }
      const truncated = last < end;
      if (!lines.length && start <= end) {
        // A single line larger than the cap: return its head rather than nothing.
        lines.push(doc.lineAt(start - 1).text.slice(0, MAX_READ_BYTES));
        last = start;
      }
      const notes: string[] = [];
      if (truncated) notes.push("stopped at " + MAX_READ_BYTES + " bytes; request a smaller range to read the rest");
      if (diskChanged) {
        notes.push("文件已在编辑器外被修改：本次返回的是编辑器里的旧缓冲（dirty=false 不代表与磁盘一致）。要基于磁盘新内容工作，先调用 revert_file。");
      }
      return {
        file: relPath(uri),
        dirty: doc.isDirty,
        diskChanged,
        totalLines: doc.lineCount,
        range: start + "-" + last,
        truncated,
        ...(notes.length ? { note: notes.join(" ") } : {}),
        content: lines.join("\n"),
      };
    },
  },
  {
    name: "create_file",
    group: "edit",
    title: "新建文件",
    description:
      "新建文件并写入内容（父目录自动创建），建完在编辑器里打开。" +
      "默认拒绝覆盖已存在的文件：要整文件覆盖传 overwrite:true；改已有文件请用 apply_edit（有 diff 审阅、可撤销）。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "文件路径（工作区相对或绝对）。" },
        content: { type: "string", description: "文件内容，默认空文件。" },
        overwrite: { type: "boolean", description: "允许覆盖已存在文件，默认 false。", default: false },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) =>
      createFile({
        file: args.file as string,
        content: args.content as string | undefined,
        overwrite: args.overwrite as boolean | undefined,
      }),
  },
  {
    name: "rename_file",
    group: "edit",
    title: "重命名/移动文件",
    description:
      "在磁盘上重命名或移动文件（可跨目录），已打开的编辑器缓冲跟着走。" +
      "import/引用不会自动改写——那是 LSP 符号重命名的事，按符号改请用 rename_symbol。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "现有文件路径。" },
        to: { type: "string", description: "新路径（可含目录）。" },
        overwrite: { type: "boolean", description: "允许覆盖目标文件，默认 false。", default: false },
      },
      required: ["file", "to"],
      additionalProperties: false,
    },
    handler: async (args) =>
      renameFile({
        file: args.file as string,
        to: args.to as string,
        overwrite: args.overwrite as boolean | undefined,
      }),
  },
  {
    name: "code_actions",
    group: "edit",
    title: "快速修复 / 源码动作",
    description:
      "列出某位置可用的 code action（快速修复、source.organizeImports、source.fixAll），并可应用其中一个。" +
      "补 import、修类型错误这类改动应由 provider 生成，不要凭记忆手写 import。" +
      "例：kind=\"source.organizeImports\" 整理导入；apply:true 应用首选动作；title 精确指定某一条。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "文件路径。" },
        line: { type: "number", description: "行号（1 起，默认 1）。", default: 1 },
        character: { type: "number", description: "列号（1 起，默认 1）。", default: 1 },
        endLine: { type: "number", description: "范围结束行（可选，默认与 line 同）。" },
        endCharacter: { type: "number", description: "范围结束列（可选）。" },
        kind: { type: "string", description: "只取某类动作：quickfix / source.organizeImports / source.fixAll。" },
        apply: { type: "boolean", description: "true 时应用首选动作（isPreferred），没有首选则取第一条。" },
        title: { type: "string", description: "按 title 精确应用某一条动作。" },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) =>
      codeActions({
        file: args.file as string,
        line: args.line as number | undefined,
        character: args.character as number | undefined,
        endLine: args.endLine as number | undefined,
        endCharacter: args.endCharacter as number | undefined,
        kind: args.kind as string | undefined,
        apply: args.apply as boolean | undefined,
        title: args.title as string | undefined,
      }),
  },
  {
    name: "replace_symbol_body",
    group: "edit",
    title: "按符号替换声明",
    description:
      "用符号名替换整个声明（签名 + 函数体），不用数行号。行号在文件变动后必然失效，" +
      "而符号范围由语言服务给出，改错范围会整段删掉下一个函数——这是行号编辑最贵的错。" +
      "同名符号有多个时直接报错并列出候选，需用 occurrence 指定（0 起）。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        symbol: { type: "string", description: "符号路径，如 \"Class.method\" 或顶层函数名。" },
        body: { type: "string", description: "新的完整声明文本（含签名与函数体）。" },
        occurrence: { type: "number", description: "同名候选里取第几个（0 起）；省略则要求唯一匹配。" },
      },
      required: ["file", "symbol", "body"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const result = await replaceSymbolBody({
        file: args.file as string,
        symbol: args.symbol as string,
        body: args.body as string,
        occurrence: args.occurrence as number | undefined,
      });
      ctx.log("replace_symbol_body " + result.file + " " + result.symbol.path + " lines " + result.replacedLines.from + "-" + result.replacedLines.to);
      return result;
    },
  },
  {
    name: "insert_after_symbol",
    group: "edit",
    title: "在符号后插入",
    description: "在某个符号声明结束之后插入文本（新函数、新导出、下一个方法）。不需要知道行号。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        symbol: { type: "string" },
        text: { type: "string", description: "要插入的文本（可多行）。" },
        occurrence: { type: "number" },
      },
      required: ["file", "symbol", "text"],
      additionalProperties: false,
    },
    handler: async (args) =>
      insertAroundSymbol({
        file: args.file as string,
        symbol: args.symbol as string,
        text: args.text as string,
        where: "after",
        occurrence: args.occurrence as number | undefined,
      }),
  },
  {
    name: "insert_before_symbol",
    group: "edit",
    title: "在符号前插入",
    description: "在某个符号声明之前插入文本（import、辅助函数、文档注释）。不需要知道行号。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        symbol: { type: "string" },
        text: { type: "string" },
        occurrence: { type: "number" },
      },
      required: ["file", "symbol", "text"],
      additionalProperties: false,
    },
    handler: async (args) =>
      insertAroundSymbol({
        file: args.file as string,
        symbol: args.symbol as string,
        text: args.text as string,
        where: "before",
        occurrence: args.occurrence as number | undefined,
      }),
  },
  {
    name: "copy_file",
    group: "edit",
    title: "复制文件",
    description:
      "按字节复制文件（父目录自动创建）。默认拒绝覆盖已存在的目标；" +
      "与 rename_file 不同，源文件保留。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "源文件路径。" },
        to: { type: "string", description: "目标路径。" },
        overwrite: { type: "boolean", description: "允许覆盖目标，默认 false。", default: false },
      },
      required: ["file", "to"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const from = resolveFileUri(args.file as string);
      const to = resolveFileUri(args.to as string);
      if (from.toString() === to.toString()) throw new Error("源与目标是同一个路径");
      if (args.overwrite !== true) {
        let exists = false;
        try {
          await vscode.workspace.fs.stat(to);
          exists = true;
        } catch {
          exists = false;
        }
        if (exists) throw new Error(relPath(to) + " 已存在；要覆盖请传 overwrite:true");
      }
      const bytes = await vscode.workspace.fs.readFile(from);
      const parent = vscode.Uri.joinPath(to, "..");
      await vscode.workspace.fs.createDirectory(parent);
      await vscode.workspace.fs.writeFile(to, bytes);
      return { copied: true, from: relPath(from), to: relPath(to), bytes: bytes.length };
    },
  },
  {
    name: "git_stage",
    title: "暂存 / 取消暂存",
    description: "把一个或多个路径加入 git 索引（unstage:true 则取消暂存）。会改仓库状态，需审批。",
    group: "edit",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "仓库路径（工作区相对或绝对）；省略用工作区根。" },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "仓库相对的路径列表；省略则整仓库（stage 用 add -A，unstage 用 reset HEAD）。",
        },
        unstage: { type: "boolean", description: "true 取消暂存（git reset HEAD）。" },
        maxEntries: { type: "number", description: "返回的状态明细条数，默认 200，上限 2000。" },
      },
      additionalProperties: false,
    },
    handler: async (args) =>
      gitStage({
        repo: args.repo as string | undefined,
        paths: args.paths as string[] | undefined,
        unstage: args.unstage as boolean | undefined,
        maxEntries: args.maxEntries as number | undefined,
      }),
  },
];
