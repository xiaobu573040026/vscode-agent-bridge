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
        cwd: { type: "string", description: "工作目录，默认工作区根。" },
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
      },
      additionalProperties: false,
    },
    handler: async (args) => svc().output(args.name as string | undefined, (args.maxChars as number) ?? 8000),
  },
  {
    name: "list_terminals",
    group: "run",
    title: "列出终端",
    description: "列出由智能体桥管理的终端，含运行状态与已捕获的字节数。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => ({ terminals: svc().list() }),
  },
];
