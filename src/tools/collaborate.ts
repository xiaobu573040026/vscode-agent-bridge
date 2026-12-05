import * as vscode from "vscode";
import { debugState, setBreakpoints, startDebug, stopDebug } from "../services/debug";
import { execute as executeVscodeCommand, listCommands } from "../services/commands";
import { focusEditor, previewUrl } from "../services/nav";
import { resolveFileUri } from "../services/workspace";
import type { ToolDefinition } from "../core/types";

export const collaborateTools: ToolDefinition[] = [
  {
    name: "debug_state",
    group: "collaborate",
    title: "Debug state",
    description: "Report whether a debug session is active, its type and the number of breakpoints.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => debugState(),
  },
  {
    name: "debug_start",
    group: "collaborate",
    title: "Start debugging",
    description:
      "Start a debug session by launch-configuration name, by debugger type, or with a full configuration object. " +
      "Lets an agent set breakpoints and inspect real runtime state instead of guessing.",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name of an existing launch.json configuration." },
        type: { type: "string", description: "Debugger type, e.g. node, python, go, lldb." },
        request: { type: "string", enum: ["launch", "attach"], default: "launch" },
        program: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        configuration: { type: "object", description: "Full DebugConfiguration object (overrides the other fields)." },
        noDebug: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
    handler: async (args) => startDebug(args as never),
  },
  {
    name: "debug_stop",
    group: "collaborate",
    title: "Stop debugging",
    description: "Stop the active debug session.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => stopDebug(),
  },
  {
    name: "set_breakpoints",
    group: "collaborate",
    title: "Set breakpoints",
    description: "Add source breakpoints at the given 1-based lines of a file.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        lines: { type: "array", items: { type: "integer", minimum: 1 } },
        enabled: { type: "boolean", default: true },
      },
      required: ["file", "lines"],
      additionalProperties: false,
    },
    handler: async (args) => setBreakpoints(resolveFileUri(args.file as string).fsPath, args.lines as number[], (args.enabled as boolean) ?? true),
  },
  {
    name: "preview_url",
    group: "collaborate",
    title: "Preview URL",
    description: "Open a URL (usually a local dev server) in the browser so the human sees the same page the agent is reasoning about.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
      additionalProperties: false,
    },
    handler: async (args) => previewUrl(args.url as string),
  },
  {
    name: "focus_editor",
    group: "collaborate",
    title: "Focus editor position",
    description: "Move the cursor/selection to a position and reveal it, so the human looks exactly where the agent is pointing.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        line: { type: "number" },
        character: { type: "number" },
        reveal: { type: "boolean", default: true },
      },
      additionalProperties: false,
    },
    handler: async (args) => focusEditor(args as never),
  },
  {
    name: "list_vscode_commands",
    group: "collaborate",
    title: "List VS Code commands",
    description: "Search the command palette registry to discover command ids.",
    inputSchema: {
      type: "object",
      properties: { filter: { type: "string" }, max: { type: "number", default: 200 } },
      additionalProperties: false,
    },
    handler: async (args) => ({ commands: await listCommands(args.filter as string | undefined, (args.max as number) ?? 200) }),
  },
  {
    name: "execute_vscode_command",
    group: "collaborate",
    title: "Execute VS Code command",
    description:
      "Run a VS Code command id. Only ids matching vsab.security.commandAllowlist are allowed, and the human is asked to confirm each run.",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        args: { type: "array", items: {} },
      },
      required: ["command"],
      additionalProperties: false,
    },
    // Approval happens once, in the registry: this tool is flagged dangerous, so
    // asking again here made the human confirm the same call twice and turned a
    // rejected second prompt into a failure of an already-approved call.
    handler: async (args) => executeVscodeCommand(args.command as string, args.args as unknown[] | undefined),
  },
  {
    name: "show_message",
    group: "collaborate",
    title: "Show message to human",
    description: "Surface a short status message in the VS Code notification area.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string" },
        level: { type: "string", enum: ["info", "warning", "error"], default: "info" },
      },
      required: ["message"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const message = args.message as string;
      const level = (args.level as string) ?? "info";
      if (level === "error") void vscode.window.showErrorMessage("Agent Bridge: " + message);
      else if (level === "warning") void vscode.window.showWarningMessage("Agent Bridge: " + message);
      else void vscode.window.showInformationMessage("Agent Bridge: " + message);
      return { shown: true };
    },
  },
];
