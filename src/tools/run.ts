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
    title: "Execute in integrated terminal",
    description:
      "Run a shell command in a VS Code integrated terminal so the human can watch it, and capture its output and exit code via shell integration. " +
      "When the terminal has no shell integration the command runs as a child process of the extension host instead, so output and exit code are still returned " +
      "(check executedIn in the result). Differs from an agent's own bash: the process inherits the editor's workspace environment and stays visible.",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command line to run." },
        cwd: { type: "string", description: "Working directory, defaults to the workspace root." },
        name: { type: "string", description: "Terminal name; reuse it to keep history in one terminal." },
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
    title: "Get terminal output",
    description: "Read the captured output (ANSI stripped) of a terminal started by execute_command.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Terminal name. Omit for the most recent one." },
        maxChars: { type: "number", default: 8000 },
      },
      additionalProperties: false,
    },
    handler: async (args) => svc().output(args.name as string | undefined, (args.maxChars as number) ?? 8000),
  },
  {
    name: "list_terminals",
    group: "run",
    title: "List terminals",
    description: "List terminals managed by Agent Bridge with their running state and captured size.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => ({ terminals: svc().list() }),
  },
];
