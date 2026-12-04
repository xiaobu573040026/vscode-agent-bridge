import * as vscode from "vscode";
import { Store } from "./core/store";
import { ToolRegistry } from "./core/registry";
import type { ToolContext, ToolGroup } from "./core/types";
import { allTools } from "./tools/index";
import { bindTerminalService } from "./tools/run";
import { TerminalService } from "./services/terminal";
import { config } from "./services/workspace";
import { HttpServer } from "./transport/http";
import { pipePath } from "./transport/pipe-name";
import { PipeServer } from "./transport/pipe";
import type { RpcHost } from "./transport/rpc";
import { SERVER_VERSION } from "./transport/rpc";
import { ControlPanel } from "./ui/panel";

const GROUPS: ToolGroup[] = ["sense", "edit", "run", "collaborate"];

let output: vscode.OutputChannel;
let store: Store;
let registry: ToolRegistry;
// One pipe per workspace folder: a multi-root window has several roots and each
// needs its own address, otherwise only the first root is reachable.
let pipeServers: PipeServer[] = [];
let httpServer: HttpServer | undefined;
let terminalService: TerminalService;
let statusItem: vscode.StatusBarItem;
let panel: ControlPanel | undefined;
let serverState: "stopped" | "running" | "error" = "stopped";
let lastError: string | undefined;

export function log(message: string): void {
  const line = "[" + new Date().toISOString().slice(11, 19) + "] " + message;
  output?.appendLine(line);
}

function enabledGroups(): Set<ToolGroup> {
  const cfg = config();
  const set = new Set<ToolGroup>();
  for (const group of GROUPS) {
    if (cfg.get<boolean>("tools." + group, group !== "collaborate")) set.add(group);
  }
  return set;
}

function workspaceRoot(): string | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || !folders.length) return undefined;
  const active = vscode.window.activeTextEditor?.document.uri;
  const match = active ? folders.find((f) => f.uri.scheme === active.scheme && active.fsPath.startsWith(f.uri.fsPath)) : undefined;
  return (match ?? folders[0]).uri.fsPath;
}

function makeHost(folder?: vscode.WorkspaceFolder): RpcHost {
  return {
    registry,
    groups: enabledGroups,
    makeContext(client: string): ToolContext {
      return {
        client,
        // The folder a request belongs to is decided by the pipe it arrived on,
        // so a client connected to the second root gets that root's boundaries.
        workspaceFolder: folder ?? vscode.workspace.workspaceFolders?.[0],
        log,
        async requireApproval(reason: string): Promise<boolean> {
          const mode = config().get<string>("security.approvalMode", "destructive-only");
          if (mode === "never") return true;
          const pick = await vscode.window.showWarningMessage("Agent Bridge: " + reason, { modal: false }, "允许", "拒绝");
          return pick === "允许";
        },
      };
    },
  };
}

async function startServers(): Promise<void> {
  await stopServers();
  if (!config().get<boolean>("enabled", true)) {
    serverState = "stopped";
    updateStatus();
    return;
  }

  const folders = vscode.workspace.workspaceFolders ?? [];
  lastError = undefined;
  try {
    if (config().get<boolean>("transport.pipe", true) && folders.length) {
      const failures: string[] = [];
      for (const folder of folders) {
        // Each root gets its own host bound to that folder; one failing root must
        // not take the others down.
        const server = new PipeServer(pipePath(folder.uri.fsPath), makeHost(folder), log);
        try {
          await server.start();
          pipeServers.push(server);
        } catch (err) {
          failures.push(folder.name + ": " + (err as Error).message);
        }
      }
      if (!pipeServers.length && failures.length) throw new Error(failures.join("; "));
      if (failures.length) log("pipe unavailable for " + failures.join("; "));
    }
    if (config().get<boolean>("transport.http", false)) {
      httpServer = new HttpServer(
        { port: config().get<number>("http.port", 3921), token: config().get<string>("http.token", "") || undefined },
        makeHost(),
        log,
      );
      await httpServer.start();
    }
    serverState = "running";
  } catch (err) {
    serverState = "error";
    lastError = (err as Error).message;
    log("start failed: " + lastError);
    void vscode.window.showErrorMessage("Agent Bridge 启动失败: " + lastError);
  }
  updateStatus();
  panel?.refresh();
}

async function stopServers(): Promise<void> {
  for (const server of pipeServers) await server.stop();
  pipeServers = [];
  if (httpServer) {
    await httpServer.stop();
    httpServer = undefined;
  }
  serverState = "stopped";
  updateStatus();
}

function updateStatus(): void {
  if (!statusItem) return;
  const pipeConns = pipeServers.reduce((sum, server) => sum + server.connections(), 0);
  const conns = pipeConns + (httpServer?.connections() ?? 0);
  statusItem.text = serverState === "running" ? "$(plug) Bridge " + (conns || "") : "$(debug-disconnect) Bridge";
  statusItem.tooltip = [
    "VSCode Agent Bridge " + SERVER_VERSION,
    "状态: " + serverState,
    pipeServers.length
      ? "管道: " + pipeServers.length + " 条 (" + pipeServers.map((s) => s.address).join(", ") + ")"
      : "管道: 关闭",
    httpServer ? "HTTP: " + httpServer.address : "HTTP: 关闭",
    "今日调用: " + store.totalCalls(),
    lastError ? "错误: " + lastError : "",
  ]
    .filter(Boolean)
    .join("\n");
  statusItem.command = "vsab.openPanel";
  statusItem.show();
}

export function getState(): unknown {
  registry.setDisabled(config().get<string[]>("disabledTools", []));
  const groups = enabledGroups();
  const enabledNames = new Set(registry.enabled(groups).map((t) => t.name));
  const stats = store.statsSnapshot();
  return {
    version: SERVER_VERSION,
    vscodeVersion: vscode.version,
    processId: process.pid,
    workspace: workspaceRoot() ?? null,
    running: serverState,
    error: lastError ?? null,
    uptimeMs: store.uptimeMs(),
    totals: { calls: store.totalCalls(), errors: store.totalErrors() },
    transports: {
      pipe: {
        enabled: config().get<boolean>("transport.pipe", true),
        address: pipeServers[0]?.address ?? (workspaceRoot() ? pipePath(workspaceRoot()!) : ""),
        channels: pipeServers.map((s) => ({ address: s.address, connections: s.connections() })),
        connections: pipeServers.reduce((sum, server) => sum + server.connections(), 0),
      },
      http: { enabled: config().get<boolean>("transport.http", false), address: httpServer?.address ?? "", connections: httpServer?.connections() ?? 0 },
    },
    security: {
      approvalMode: config().get<string>("security.approvalMode", "destructive-only"),
      workspaceOnly: config().get<boolean>("security.workspaceOnly", true),
      allowlist: config().get<string[]>("security.commandAllowlist", []),
      tokenSet: !!(config().get<string>("http.token", "") || ""),
      auditMax: config().get<number>("audit.maxEntries", 500),
      port: config().get<number>("http.port", 3921),
    },
    tools: registry.all().map((t) => ({
      name: t.name,
      group: t.group,
      title: t.title,
      description: t.description,
      dangerous: !!t.dangerous,
      global: !!t.global,
      enabled: enabledNames.has(t.name),
      stat: stats[t.name] ?? { calls: 0, errors: 0, avgMs: 0, p95Ms: 0, lastAt: 0 },
    })),
    audit: store.audit().slice(-120).reverse(),
  };
}

export async function handlePanelMessage(message: Record<string, unknown>): Promise<void> {
  const type = message.type as string;
  const cfg = config();
  try {
    if (type === "toggleGroup") {
      await cfg.update("tools." + message.group, message.enabled as boolean, vscode.ConfigurationTarget.Global);
    } else if (type === "toggleTool") {
      const name = message.tool as string;
      const current = new Set(cfg.get<string[]>("disabledTools", []));
      if (message.enabled) current.delete(name);
      else current.add(name);
      await cfg.update("disabledTools", [...current], vscode.ConfigurationTarget.Global);
    } else if (type === "setConfig") {
      const key = message.key as string;
      await cfg.update(key, message.value, vscode.ConfigurationTarget.Global);
    } else if (type === "restart") {
      await startServers();
    } else if (type === "stop") {
      await stopServers();
    } else if (type === "clearAudit") {
      store.reset();
    } else if (type === "copy") {
      await vscode.env.clipboard.writeText(message.text as string);
      void vscode.window.showInformationMessage("已复制到剪贴板");
    } else if (type === "openConfig") {
      await vscode.commands.executeCommand("workbench.action.openSettings", "vsab");
    }
  } finally {
    panel?.refresh();
  }
}

export function clientConfigs(): Record<string, string> {
  const root = workspaceRoot() ?? "";
  const pipe = root ? pipePath(root) : "";
  const httpUrl = httpServer?.address ?? "http://127.0.0.1:" + config().get<number>("http.port", 3921) + "/mcp";
  const cli = "npx -y vscode-agent-bridge mcp --workspace " + JSON.stringify(root);
  return {
    mcpStdio: JSON.stringify({ mcpServers: { vsab: { command: "npx", args: ["-y", "vscode-agent-bridge", "mcp", "--workspace", root] } } }, null, 2),
    mcpHttp: JSON.stringify({ mcpServers: { vsab: { type: "http", url: httpUrl } } }, null, 2),
    cli: "vsab call get_diagnostics --json '{\"changedOnly\":true}'",
    rawPipe: pipe,
    shell: cli,
  };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  output = vscode.window.createOutputChannel("Agent Bridge");
  store = new Store(config().get<number>("audit.maxEntries", 500));
  registry = new ToolRegistry(store);
  registry.register(...allTools);
  terminalService = new TerminalService();
  bindTerminalService(terminalService);

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  updateStatus();

  context.subscriptions.push(
    output,
    statusItem,
    { dispose: () => void stopServers() },
    { dispose: () => terminalService.dispose() },
    vscode.commands.registerCommand("vsab.openPanel", () => {
      panel = ControlPanel.show(panel, { getState, onMessage: handlePanelMessage, clientConfigs });
    }),
    vscode.commands.registerCommand("vsab.startServer", async () => {
      await startServers();
      void vscode.window.showInformationMessage("Agent Bridge: " + serverState);
    }),
    vscode.commands.registerCommand("vsab.stopServer", async () => {
      await stopServers();
      void vscode.window.showInformationMessage("Agent Bridge 已停止");
    }),
    vscode.commands.registerCommand("vsab.copyConfig", async () => {
      const cfgText = clientConfigs().mcpStdio;
      await vscode.env.clipboard.writeText(cfgText);
      void vscode.window.showInformationMessage("MCP 客户端配置已复制");
    }),
    vscode.commands.registerCommand("vsab.showLog", () => output.show()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("vsab")) {
        log("configuration changed");
        void startServers();
        panel?.refresh();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(() => updateStatus()),
  );

  await startServers();
  log("activated: " + SERVER_VERSION + " workspace=" + (workspaceRoot() ?? "<none>"));
}

export async function deactivate(): Promise<void> {
  await stopServers();
}
