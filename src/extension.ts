import * as path from "path";
import * as vscode from "vscode";
import { Store } from "./core/store";
import { DEFAULT_RESULT_BUDGET, ToolRegistry } from "./core/registry";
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
/** Abs path of the installed extension, used to point clients at the bundled CLI. */
let extensionRoot = "";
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

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function workspaceRoot(): string | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || !folders.length) return undefined;
  const active = vscode.window.activeTextEditor?.document.uri;
  // A bare startsWith would map "C:/repo-other" onto folder "C:/repo"; compare
  // path segments instead.
  const match = active ? folders.find((f) => f.uri.scheme === active.scheme && isInside(active.fsPath, f.uri.fsPath)) : undefined;
  return (match ?? folders[0]).uri.fsPath;
}

function makeHost(folder?: vscode.WorkspaceFolder): RpcHost {
  return {
    registry,
    groups: enabledGroups,
    makeContext(client: string, signal?: AbortSignal, approvalMode?: string): ToolContext {
      // A request may pin the approval mode: "never" lets a scripted regression
      // exercise the write tools without touching the user's setting, "always"
      // forces a prompt for one destructive call. The setting stays the default.
      const requested =
        approvalMode === "always" || approvalMode === "never" || approvalMode === "destructive-only" ? approvalMode : undefined;
      const mode = (requested ??
        config().get<string>("security.approvalMode", "destructive-only") ??
        "destructive-only") as ToolContext["approvalMode"];
      return {
        client,
        signal,
        // The folder a request belongs to is decided by the pipe it arrived on,
        // so a client connected to the second root gets that root's boundaries.
        workspaceFolder: folder ?? vscode.workspace.workspaceFolders?.[0],
        approvalMode: mode,
        log,
        async requireApproval(reason: string): Promise<boolean> {
          if (mode === "never") return true;
          // A notification nobody answers never resolves, so an agent session used to
          // hang until the MCP client gave up. Answer for the human after a bound and
          // report the refusal explicitly instead of stalling silently.
          const timeoutMs = Math.max(0, config().get<number>("security.approvalTimeoutMs", 60000));
          const pick = vscode.window.showWarningMessage("智能体桥: " + reason, { modal: false }, "允许", "拒绝");
          if (!timeoutMs) return (await pick) === "允许";
          const answered = await Promise.race([
            pick,
            new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
          ]);
          if (answered === undefined) {
            log("approval timed out after " + timeoutMs + "ms: " + reason);
            // Silent refusal is indistinguishable from a human clicking 拒绝, and in an
            // unattended session it happens on every write. Say it out loud.
            void vscode.window.showWarningMessage(
              "智能体桥: 审批超时 " + Math.round(timeoutMs / 1000) + "s 无人响应，已按拒绝处理 —— " + reason,
            );
            return false;
          }
          return answered === "允许";
        },
      };
    },
  };
}

/** Config changes fire startServers() without awaiting it; two overlapping runs
 * used to leave the first HTTP listener alive and the port unusable. */
let startingServers: Promise<void> | undefined;
let restartWanted = false;

async function startServers(): Promise<void> {
  if (startingServers) {
    restartWanted = true;
    return startingServers;
  }
  startingServers = (async () => {
    do {
      restartWanted = false;
      await startServersOnce();
    } while (restartWanted);
  })();
  try {
    await startingServers;
  } finally {
    startingServers = undefined;
  }
}

async function startServersOnce(): Promise<void> {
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
      // One listen port means one workspace root. Silence here made every relative
      // path of the second root fail with "path escapes the workspace", so the
      // choice is explicit (vsab.http.workspace) and logged.
      const httpRoot = pickHttpFolder(folders);
      if (folders.length > 1) {
        log(
          "http serves only one root (" + (httpRoot?.name ?? "none") + "); other roots are reachable through the pipe transport. " +
            "Set vsab.http.workspace to choose a different root.",
        );
      }
      httpServer = new HttpServer(
        { port: config().get<number>("http.port", 3921), token: config().get<string>("http.token", "") || undefined },
        makeHost(httpRoot),
        log,
      );
      await httpServer.start();
    }
    serverState = "running";
  } catch (err) {
    serverState = "error";
    lastError = (err as Error).message;
    log("start failed: " + lastError);
    void vscode.window.showErrorMessage("智能体桥 启动失败: " + lastError);
  }
  updateStatus();
  panel?.refresh();
}

function pickHttpFolder(folders: readonly vscode.WorkspaceFolder[]): vscode.WorkspaceFolder | undefined {
  if (!folders.length) return undefined;
  const wanted = (config().get<string>("http.workspace", "") || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (wanted) {
    const lower = wanted.toLowerCase();
    const match = folders.find((f) => {
      const fsPath = f.uri.fsPath.replace(/\\/g, "/").replace(/\/+$/, "");
      return fsPath === wanted || fsPath.toLowerCase() === lower || f.name === wanted;
    });
    if (match) return match;
    log("vsab.http.workspace='" + wanted + "' matches no folder; falling back to " + folders[0].name);
  }
  return folders[0];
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
    "VSCode 智能体桥 " + SERVER_VERSION,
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
  const token = config().get<string>("http.token", "") || "";
  // The npm package is not published, so "npx -y vscode-agent-bridge" would 404.
  // Point clients at the CLI that ships inside this installed extension.
  const cliPath = extensionRoot ? path.join(extensionRoot, "dist", "cli.js") : "";
  const localArgs = cliPath ? [cliPath, "mcp", "--workspace", root] : [];
  return {
    mcpStdio: JSON.stringify({ mcpServers: { vsab: { command: "node", args: localArgs } } }, null, 2),
    mcpStdioNpx: JSON.stringify({ mcpServers: { vsab: { command: "npx", args: ["-y", "vscode-agent-bridge", "mcp", "--workspace", root] } } }, null, 2),
    mcpHttp: JSON.stringify(
      { mcpServers: { vsab: token ? { type: "http", url: httpUrl, headers: { Authorization: "Bearer " + token } } : { type: "http", url: httpUrl } } },
      null,
      2,
    ),
    cli: "vscode-agent-bridge call get_diagnostics --json '{\"changedOnly\":true}' --workspace " + JSON.stringify(root),
    rawPipe: pipe,
    shell: "node " + JSON.stringify(cliPath) + " mcp --workspace " + JSON.stringify(root),
  };
}

/**
 * Character budget and hard-gate opt-out are settings, read on activation and on
 * change. They live outside the per-call context because they are policy about
 * the response channel itself, not about one request.
 */
function applyLimits(): void {
  registry.setResultBudget(config().get<number>("limits.maxResultChars", DEFAULT_RESULT_BUDGET));
  registry.setDangerousCommandBypass(config().get<boolean>("security.allowDangerousCommands", false));
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  extensionRoot = context.extensionUri.fsPath;
  output = vscode.window.createOutputChannel("智能体桥");
  store = new Store(config().get<number>("audit.maxEntries", 500));
  registry = new ToolRegistry(store);
  registry.register(...allTools);
  applyLimits();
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
      void vscode.window.showInformationMessage("智能体桥: " + serverState);
    }),
    vscode.commands.registerCommand("vsab.stopServer", async () => {
      await stopServers();
      void vscode.window.showInformationMessage("智能体桥 已停止");
    }),
    vscode.commands.registerCommand("vsab.copyConfig", async () => {
      const cfgText = clientConfigs().mcpStdio;
      await vscode.env.clipboard.writeText(cfgText);
      void vscode.window.showInformationMessage("MCP 客户端配置已复制");
    }),
    vscode.commands.registerCommand("vsab.showLog", () => output.show()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("vsab")) return;
      log("configuration changed");
      // Tool switches and security knobs are read per call, so they must not
      // tear down live client connections. Only transport/port/enable changes do.
      const needsRestart =
        e.affectsConfiguration("vsab.enabled") ||
        e.affectsConfiguration("vsab.transport") ||
        e.affectsConfiguration("vsab.http");
      registry.setDisabled(config().get<string[]>("disabledTools", []));
      applyLimits();
      if (needsRestart) void startServers();
      panel?.refresh();
      updateStatus();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => updateStatus()),
  );

  await startServers();
  log("activated: " + SERVER_VERSION + " workspace=" + (workspaceRoot() ?? "<none>"));
}

export async function deactivate(): Promise<void> {
  await stopServers();
}
