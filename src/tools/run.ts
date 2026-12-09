import * as vscode from "vscode";
import path from "node:path";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { runAndCheck, type RunAndCheckOptions } from "../services/fcheck";
import type { TerminalService } from "../services/terminal";
import type { ToolDefinition } from "../core/types";

let terminalService: TerminalService | undefined;

export function bindTerminalService(service: TerminalService): void {
  terminalService = service;
}

function svc(): TerminalService {
  if (!terminalService) throw new Error("terminal service is not initialised");
  return terminalService;
}

export const runTools: ToolDefinition[] = [
  {
    name: "execute_command",
    group: "run",
    title: "在集成终端执行",
    description:
      "在 VS Code 集成终端里执行 shell 命令，让人能看见，并通过 shell 集成捕获输出与退出码。" +
      "终端没有 shell 集成时，命令改为扩展宿主的子进程执行，输出与退出码仍然返回（看结果里的 executedIn）。" +
      "与智能体自带的 bash 不同：进程继承编辑器的工作区环境，而且始终可见。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的命令行。" },
        cwd: { type: "string", description: "工作目录，默认工作区根（不是 VS Code 安装目录）。" },
        name: { type: "string", description: "终端名；复用同名可把历史留在同一个终端里。" },
        timeoutMs: { type: "number", default: 120000 },
        show: { type: "boolean", default: true },
      },
      required: ["command"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => svc().execute({ ...(args as never as { command: string }), signal: ctx.signal }),
  },
  {
    name: "get_terminal_output",
    group: "run",
    title: "读取终端输出",
    description: "读取 execute_command 启动的终端已捕获的输出（已去 ANSI 转义）。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "终端名。省略则取最近的一个。" },
        maxChars: { type: "number", default: 8000 },
        tailLines: { type: "number", description: "只保留最后 N 行（看长日志的结尾结论）。" },
      },
      additionalProperties: false,
    },
    handler: async (args) =>
      svc().output(
        args.name as string | undefined,
        (args.maxChars as number) ?? 8000,
        args.tailLines as number | undefined,
      ),
  },
  {
    name: "list_terminals",
    group: "run",
    title: "列出终端",
    description: "列出由智能体桥管理的终端，含运行状态与已捕获的字节数。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => ({ terminals: svc().list() }),
  },
  {
    name: "run_and_check",
    group: "run",
    title: "执行并自检诊断",
    description:
      "在集成终端跑命令，然后对比命令前后的语言服务诊断，返回 exitCode、输出、新增诊断（introduced）、" +
      "被消除的诊断（fixed）与剩余总数。默认只检查 git 变更的文件，也可用 files 精确限定。" +
      "这是自验闭环：改完代码跑一次就知道自己有没有把东西弄坏，不用再手动 get_diagnostics 拼对。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的命令行。" },
        cwd: { type: "string", description: "工作目录，默认工作区根。" },
        name: { type: "string", description: "终端名；复用同名可把历史留在同一个终端里。" },
        timeoutMs: { type: "number", default: 120000 },
        show: { type: "boolean", default: true },
        files: {
          type: "array",
          items: { type: "string" },
          description: "只检查这些文件（工作区相对或绝对路径）；给定时不再走 git 变更集。",
        },
        changedOnly: {
          type: "boolean",
          default: true,
          description: "未给 files 时是否只看 git 变更文件；false 则看全工作区。",
        },
        settleMs: {
          type: "number",
          default: 2500,
          description: "命令结束后最少等语言服务刷新诊断的毫秒数（上限 8000）；诊断看起来没变时会自动再等最多 5000ms。",
        },
        maxResults: { type: "number", default: 80 },
        severities: {
          type: "array",
          items: { type: "string", enum: ["error", "warning", "information", "hint"] },
          description: "要对比的诊断级别，默认 [error, warning]。",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      try {
        const root = ctx.workspaceFolder?.uri.fsPath;
        const ensureOpen = async (relFiles: string[]): Promise<number> => {
          if (!root) return 0;
          const opened = new Set(
            vscode.workspace.textDocuments.map((doc) => doc.uri.fsPath.toLowerCase()),
          );
          const limit = Math.min(relFiles.length, 8);
          let openedNow = 0;
          for (let index = 0; index < limit; index += 1) {
            const abs = path.resolve(root, relFiles[index]);
            if (opened.has(abs.toLowerCase())) continue;
            // A file that does not exist yet cannot be revealed, and an unrevealed file
            // gets no diagnostics — the command that creates it would look invisible.
            if (!existsSync(abs)) {
              mkdirSync(path.dirname(abs), { recursive: true });
              writeFileSync(abs, "", "utf8");
            }
            try {
              // `vscode.open` is what a user click does: it creates an editor, which is what
              // activates the language extension. Opening the document silently is not enough
              // -- the TypeScript extension only starts for a file shown in an editor, so a
              // silent open yields no diagnostics at all.
              await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(abs));
              openedNow += 1;
            } catch {
              try {
                await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
                openedNow += 1;
              } catch {
                // The file may be gone or unreadable; the diagnostic diff still works.
              }
            }
          }
          return openedNow;
        };
        return await runAndCheck(
          svc(),
          {
            ...(args as unknown as RunAndCheckOptions),
            defaultCwd: root,
            ensureOpen,
          },
          ctx.signal,
        );
      } catch (error) {
        // Name the tool in the failure: the dispatcher returns "message" only, and a bare
        // "terminal service is not initialised" does not say which call produced it.
        throw new Error("run_and_check 失败：" + (error instanceof Error ? error.message : String(error)));
      }
    },
  },
];
