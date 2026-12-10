import * as vscode from "vscode";
// 调试四件套注册在 run 组：collaborate 默认关闭，而"下断点看运行时"是日常动作，不该要用户先开组。
import { BreakpointSpec, clearBreakpoints, debugContinue, debugEvaluate, debugPause, debugScopes, debugStack, debugState, debugThreads, debugVariables, setBreakpoints, startDebug, stopDebug } from "../services/debug";
import { execute as executeVscodeCommand, listCommands } from "../services/commands";
import { focusEditor, previewUrl } from "../services/nav";
import { resolveFileUri } from "../services/workspace";
import type { ToolDefinition } from "../core/types";

export const collaborateTools: ToolDefinition[] = [
  {
    name: "debug_state",
    group: "run",
    title: "调试状态",
    description: "报告是否有调试会话在运行、其类型以及断点数量。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => debugState(),
  },
  {
    name: "debug_start",
    group: "run",
    title: "启动调试",
    description:
      "按 launch 配置名、按调试器类型，或给一份完整配置对象来启动调试会话。" +
      "让智能体可以下断点、看真实运行时状态，而不是靠猜。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "已存在的 launch.json 配置名。" },
        type: { type: "string", description: "调试器类型，例如 node、python、go、lldb。" },
        request: { type: "string", enum: ["launch", "attach"], default: "launch" },
        program: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        configuration: { type: "object", description: "完整的 DebugConfiguration 对象（会覆盖其它字段）。" },
        noDebug: { type: "boolean", default: false },
        file: {
          type: "string",
          description: "只给文件时的快捷方式（等价于 type=node + program），相对 workspace 根。",
        },
      },
      additionalProperties: false,
    },
    handler: async (args) => startDebug(args as never),
  },
  {
    name: "debug_stop",
    group: "run",
    title: "停止调试",
    description: "停止当前活动的调试会话。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => stopDebug(),
  },
  {
    name: "set_breakpoints",
    group: "run",
    title: "设置断点",
    description:
      "在文件的指定行（从 1 开始）设置源码断点。无条件断点用 lines；需要「只在这个 id 上停」时用 breakpoints，" +
      "每项可带 condition（表达式为真才停）/ hitCondition（命中次数）/ logMessage（logpoint，不暂停只打日志）。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        lines: { type: "array", items: { type: "integer", minimum: 1 }, description: "无条件断点行号。" },
        enabled: { type: "boolean", default: true },
        breakpoints: {
          type: "array",
          description: "带条件的断点（与 lines 可同时给）。",
          items: {
            type: "object",
            properties: {
              line: { type: "integer", minimum: 1 },
              enabled: { type: "boolean" },
              condition: { type: "string", description: "条件表达式，如 `i === 3`。" },
              hitCondition: { type: "string", description: "命中次数，如 `5` 或 `5-`。" },
              logMessage: { type: "string", description: "logpoint 模板，如 `i={i}`；给了就不暂停。" },
            },
            required: ["line"],
            additionalProperties: false,
          },
        },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) =>
      setBreakpoints(
        resolveFileUri(args.file as string).fsPath,
        (args.lines as number[] | undefined) ?? [],
        (args.enabled as boolean) ?? true,
        (args.breakpoints as BreakpointSpec[] | undefined) ?? [],
      ),
  },
  {
    name: "preview_url",
    group: "collaborate",
    title: "预览 URL",
    description: "在浏览器里打开一个 URL（通常是本地开发服务器），让人看到智能体正在推理的那个页面。",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
      additionalProperties: false,
    },
    handler: async (args) => previewUrl(args.url as string),
  },
  {
    name: "debug_continue",
    group: "run",
    title: "继续执行",
    description:
      "让停住的程序继续跑（DAP continue），跑到下一个断点或结束。多断点调试的必需能力 —— " +
      "只有 debug_stop 时只能丢掉整个会话。不给 threadId 时取第一个线程。",
    inputSchema: {
      type: "object",
      properties: { threadId: { type: "integer", description: "线程 id（debug_threads 返回）。" } },
      additionalProperties: false,
    },
    handler: async (args) => debugContinue(args as never),
  },
  {
    name: "debug_pause",
    group: "run",
    title: "暂停程序",
    description: "暂停正在运行的线程（DAP pause），用于没有断点、但想看程序此刻在哪。",
    inputSchema: {
      type: "object",
      properties: { threadId: { type: "integer", description: "线程 id。" } },
      additionalProperties: false,
    },
    handler: async (args) => debugPause(args as never),
  },
  {
    name: "clear_breakpoints",
    group: "run",
    title: "清除断点",
    description:
      "清空断点：不给 file 时清全部，给了只清该文件的。断点是累积的（set_breakpoints 不覆盖），" +
      "连续几次下断点后会堆一堆过期断点，调完一处要记得清。",
    inputSchema: {
      type: "object",
      properties: { file: { type: "string", description: "只清这个文件的断点。" } },
      additionalProperties: false,
    },
    handler: async (args) => clearBreakpoints((args as { file?: string }).file),
  },
  {
    name: "debug_threads",
    group: "run",
    title: "调试线程",
    description: "列出活动调试会话里的线程（DAP threads）。程序停在断点上时才有意义。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => debugThreads(),
  },
  {
    name: "debug_stack",
    group: "run",
    title: "调用栈",
    description:
      "读当前栈帧（DAP stackTrace），回函数名与 文件:行:列。不给 threadId 时取第一个线程。" +
      "配合 debug_evaluate 就能在真实运行时上查值，而不是靠读代码猜。",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "integer", description: "线程 id；省略则用第一个线程。" },
        levels: { type: "integer", minimum: 1, maximum: 200, default: 20 },
      },
      additionalProperties: false,
    },
    handler: async (args) => debugStack(args as never),
  },
  {
    name: "debug_evaluate",
    group: "run",
    title: "在帧上求值",
    description:
      "在指定栈帧上求值（DAP evaluate），用于读变量、调用纯函数、确认运行时真实值。" +
      "frameId 来自 debug_stack 的返回；省略则在顶层求值。表达式由被调试程序执行，属危险操作。",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        expression: { type: "string", description: "要执行的表达式，例如 `user.name` 或 `count + 1`。" },
        frameId: {
          type: "integer",
          description: "栈帧 id（debug_stack 返回）。省略时自动取第一个帧；不取帧会在全局求值，局部变量全部不可见。",
        },
        threadId: { type: "integer", description: "线程 id；给了 frameId 时可省略。" },
        context: { type: "string", enum: ["watch", "repl", "hover", "clipboard", "variables"], default: "watch" },
      },
      required: ["expression"],
      additionalProperties: false,
    },
    handler: async (args) => debugEvaluate(args as never),
  },
  {
    name: "debug_scopes",
    group: "run",
    title: "调试作用域",
    description:
      "取某个栈帧的可见作用域（DAP scopes，通常是 Local/Closure/Global），每个作用域带 variablesReference。" +
      "frameId 来自 debug_stack；接着用 debug_variables 展开具体变量。",
    inputSchema: {
      type: "object",
      properties: { frameId: { type: "integer", description: "栈帧 id（debug_stack 返回）。" } },
      required: ["frameId"],
      additionalProperties: false,
    },
    handler: async (args) => debugScopes(args as never),
  },
  {
    name: "debug_variables",
    group: "run",
    title: "展开变量",
    description:
      "展开一个变量容器（DAP variables）：变量名、值、类型，子项自带新的 variablesReference 可继续展开。" +
      "variablesReference 来自 debug_scopes 或 debug_evaluate。",
    inputSchema: {
      type: "object",
      properties: {
        variablesReference: { type: "integer", description: "debug_scopes / debug_evaluate 返回的引用号。" },
        depth: { type: "integer", minimum: 1, maximum: 500, default: 200, description: "最多回多少项。" },
      },
      required: ["variablesReference"],
      additionalProperties: false,
    },
    handler: async (args) => debugVariables(args as never),
  },
  {
    name: "focus_editor",
    group: "collaborate",
    title: "聚焦编辑器位置",
    description: "把光标/选区移到某个位置并滚动到可见，让人看向智能体所指的那一行。",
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
    title: "列出 VS Code 命令",
    description: "检索命令面板注册表，找出可用的命令 id。",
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
    title: "执行 VS Code 命令",
    description:
      "执行一个 VS Code 命令 id。只允许命中 vsab.security.commandAllowlist 的 id，且每次执行都要人确认。",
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
    title: "向人显示消息",
    description: "在 VS Code 通知区显示一条简短状态消息。",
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
      if (level === "error") void vscode.window.showErrorMessage("智能体桥: " + message);
      else if (level === "warning") void vscode.window.showWarningMessage("智能体桥: " + message);
      else void vscode.window.showInformationMessage("智能体桥: " + message);
      return { shown: true };
    },
  },
];
