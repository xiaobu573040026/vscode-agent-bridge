#!/usr/bin/env node
/**
 * vscode-agent-bridge CLI.
 *
 * Bridges any stdio MCP client to the extension's per-workspace channel:
 *   vscode-agent-bridge mcp    --workspace <path>   stdio MCP <-> named pipe
 *   vscode-agent-bridge call   <tool> --json '<args>' [--workspace <path>]
 *   vscode-agent-bridge list   [--workspace <path>]
 *   vscode-agent-bridge doctor [--workspace <path>]
 *
 * The `mcp` command answers the handshake and `tools/list` itself, and starts VS
 * Code on demand when a tool actually needs the editor. It used to connect once
 * at startup and exit(1) when the channel was missing, which made every
 * mcp__vscode__* tool vanish from the client while VS Code was closed.
 */
import * as path from "path";
import { Backend } from "./transport/backend";
import { pipePath } from "./transport/pipe-name";
import { PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "./transport/rpc";
import { catalogToolsList, parseGroups } from "./tools/catalog-shape";
import type { CatalogEntry } from "./tools/catalog-shape";
import type { EnsureOptions, SpawnMode } from "./transport/launch";
import type { ToolGroup } from "./core/types";

/**
 * Build-time snapshot of the registry, injected by esbuild as a JSON literal.
 * `typeof` guards it so a plain `tsc` build (or a stale define) degrades to an
 * empty catalog instead of throwing a ReferenceError at runtime.
 */
declare const __VSAB_CATALOG__: CatalogEntry[] | undefined;

/** Refuse unbounded growth when a client never sends a newline. */
const MAX_STDIN_BUFFER = 8 * 1024 * 1024;
/**
 * Must stay below the MCP host's toolCallTimeoutMs (the shipped profile uses
 * 120000) so a stuck call comes back as an isError result the model can read
 * instead of being killed silently by the client.
 */
const BACKEND_TIMEOUT_MS = 110_000;
const PROBE_TIMEOUT_MS = 60_000;
const COMMANDS = ["mcp", "call", "list", "doctor", "config"] as const;

interface Options {
  command: "mcp" | "call" | "list" | "doctor" | "config" | "help";
  workspace: string;
  tool?: string;
  args: Record<string, unknown>;
  /** config 子命令输出格式，默认 yaml（DSH 的 bridge row）。 */
  format: "yaml" | "json";
  /** MCP server 名，决定工具前缀（默认 vscode → mcp__vscode__*）。 */
  serverName: string;
  /** 何时自动拉起 VS Code。默认 on-demand：只在真正要用编辑器时启动。 */
  spawn: SpawnMode;
  spawnTimeoutMs: number;
  /** --reuse-window 会替换用户当前窗口内容，默认关闭。 */
  reuseWindow: boolean;
  /**
   * 请求级审批模式：覆盖扩展设置 security.approvalMode 一次。
   * 写类工具的脚本化回归靠它（--approval-mode never），不必改用户设置。
   */
  approvalMode?: "always" | "destructive-only" | "never";
  /** 离线清单暴露哪些工具组；默认与扩展默认一致。 */
  groups?: ToolGroup[];
}

function usageError(message: string): never {
  console.error(message);
  console.error("run with --help for usage");
  process.exit(2);
}

/** A flag value may not be another flag: "--workspace --json" used to eat the flag. */
function flagValue(argv: string[], i: number, flag: string): string {
  const value = argv[i];
  if (value === undefined || value.startsWith("-")) usageError(flag + " needs a value");
  return value;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    command: "help",
    workspace: process.cwd(),
    args: {},
    format: "yaml",
    serverName: "vscode",
    spawn: "on-demand",
    spawnTimeoutMs: 90_000,
    reuseWindow: false,
  };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--workspace" || a === "-w") {
      opts.workspace = flagValue(argv, ++i, a);
    } else if (a.startsWith("--workspace=") || a.startsWith("-w=")) {
      opts.workspace = a.slice(a.indexOf("=") + 1) || usageError(a + " needs a value");
    } else if (a === "--json" || a === "-j") {
      const raw = flagValue(argv, ++i, a);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        usageError("invalid --json payload: " + (err as Error).message);
      }
      // Objects only: a string would be exploded into character keys by the
      // tool schema, and 5/null silently became "no arguments".
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        usageError("--json must be a JSON object, got " + JSON.stringify(parsed));
      }
      opts.args = parsed as Record<string, unknown>;
    } else if (a === "--format" || a === "-f") {
      const value = flagValue(argv, ++i, a);
      if (value !== "yaml" && value !== "json") usageError("invalid --format: " + value + " (expected yaml or json)");
      opts.format = value;
    } else if (a === "--approval-mode") {
      const value = flagValue(argv, ++i, a);
      if (value !== "always" && value !== "destructive-only" && value !== "never") {
        usageError("invalid --approval-mode: " + value + " (expected always, destructive-only or never)");
      }
      opts.approvalMode = value;
    } else if (a === "--server-name") {
      opts.serverName = flagValue(argv, ++i, a);
    } else if (a === "--spawn") {
      const value = flagValue(argv, ++i, a);
      if (value !== "never" && value !== "on-demand" && value !== "always") {
        usageError("invalid --spawn: " + value + " (expected never, on-demand or always)");
      }
      opts.spawn = value;
    } else if (a === "--no-spawn") {
      opts.spawn = "never";
    } else if (a === "--spawn-timeout") {
      const raw = flagValue(argv, ++i, a);
      const ms = Number(raw);
      if (!Number.isFinite(ms) || ms < 0 || ms > 600_000) usageError("invalid --spawn-timeout: " + raw + " (milliseconds, 0-600000)");
      opts.spawnTimeoutMs = ms;
    } else if (a === "--reuse-window") {
      opts.reuseWindow = true;
    } else if (a === "--groups") {
      try {
        opts.groups = parseGroups(flagValue(argv, ++i, a));
      } catch (err) {
        usageError((err as Error).message);
      }
    } else if (a === "--version" || a === "-v") {
      console.log(SERVER_VERSION);
      process.exit(0);
    } else if (a === "--help" || a === "-h") {
      opts.command = "help";
      return opts;
    } else if (a.startsWith("-")) {
      usageError("unknown flag: " + a);
    } else {
      rest.push(a);
    }
  }
  const cmd = rest[0];
  if (cmd === undefined) return opts;
  if (!(COMMANDS as readonly string[]).includes(cmd)) usageError("unknown command: " + cmd);
  opts.command = cmd as Options["command"];
  if (cmd === "call") {
    opts.tool = rest[1];
    if (!opts.tool) usageError("usage: vscode-agent-bridge call <tool> --json '<args>'");
  }
  return opts;
}

function help(): void {
  console.log([
    "vscode-agent-bridge " + SERVER_VERSION + " —— 把 MCP 客户端桥接到 VS Code 智能体桥扩展",
    "",
    "Usage:",
    "  vscode-agent-bridge mcp    [--workspace <dir>] [--approval-mode <mode>]",
    "                                                            run a stdio MCP server backed by the extension",
    "  vscode-agent-bridge call   <tool> [--json <args>] [--workspace <dir>]",
    "  vscode-agent-bridge list   [--workspace <dir>]",
    "  vscode-agent-bridge doctor [--workspace <dir>]",
    "  vscode-agent-bridge config [--format yaml|json] [--server-name <name>] [--workspace <dir>]",
    "                                                            print a ready-to-paste client entry",
    "                                                            (yaml = DSH profile bridge row, json = mcpServers)",
    "",
    "Editor startup:",
    "  --spawn on-demand   (default) answer the handshake and tools/list locally, and",
    "                      launch VS Code on this folder the first time a tool needs it",
    "  --spawn always      also warm the editor up right after initialize",
    "  --spawn never       never launch anything; the bridge stays offline instead",
    "  --no-spawn          same as --spawn never",
    "  --spawn-timeout <ms>  how long to wait for the channel after launching (default 90000;",
    "                      a cold start measured 70-110s on Windows)",
    "  --reuse-window      reuse the focused VS Code window instead of opening a new one",
    "",
    "  --groups sense,edit,run,collaborate   which groups the offline tool list exposes",
    "                                        (default: sense,edit,run)",
    "",
    "  --approval-mode <always|destructive-only|never>",
    "                      attach this to every forwarded tools/call, so a headless",
    "                      client never stalls on the editor's approval prompt; the",
    "                      editor still enforces workspaceOnly. Default: whatever",
    "                      `vsab.security.approvalMode` says.",
    "",
    "The workspace defaults to the current directory. It must match the folder that is open in VS Code,",
    "because the channel name is derived from the folder path.",
  ].join("\n"));
}

/**
 * Parse the client's stdin framing. MCP stdio is NDJSON, but some clients still
 * send LSP Content-Length headers, so both are accepted. A line that is neither
 * is reported and skipped — returning early on it used to wedge stdin forever.
 */
function frameReader(onMessage: (json: string) => void, onJunk: (line: string) => void): (chunk: Buffer) => void {
  let buffer: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    for (;;) {
      while (buffer.length && (buffer[0] === 10 || buffer[0] === 13)) buffer = buffer.subarray(1);
      if (!buffer.length) return;
      const nl = buffer.indexOf(10);
      if (nl >= 0) {
        const first = buffer.subarray(0, nl).toString("utf8").replace(/\r$/, "");
        // A header that arrived split across chunks used to be read as a junk
        // line, which dropped the header AND glued its body onto the next
        // message. Recognise the first line and wait for the blank line instead.
        if (/^content-length\s*:/i.test(first)) {
          const crlf = buffer.indexOf("\r\n\r\n");
          const lf = buffer.indexOf("\n\n");
          let end = -1;
          let sep = 0;
          if (crlf >= 0 && (lf < 0 || crlf <= lf)) {
            end = crlf;
            sep = 4;
          } else if (lf >= 0) {
            end = lf;
            sep = 2;
          }
          if (end < 0) {
            if (buffer.length > MAX_STDIN_BUFFER) {
              onJunk("header exceeds " + MAX_STDIN_BUFFER + " bytes; dropping it");
              buffer = Buffer.alloc(0);
            }
            return;
          }
          const header = buffer.subarray(0, end).toString("utf8");
          const match = /content-length\s*:\s*(\d+)/i.exec(header);
          if (!match) {
            buffer = buffer.subarray(end + sep);
            continue;
          }
          const length = Number(match[1]);
          if (!Number.isFinite(length) || length > MAX_STDIN_BUFFER) {
            // An over-claimed length would otherwise wait forever and grow the
            // buffer without ever tripping the no-newline guard below.
            onJunk("declared Content-Length " + match[1] + " exceeds " + MAX_STDIN_BUFFER + "; dropping the frame");
            buffer = Buffer.alloc(0);
            return;
          }
          const start = end + sep;
          if (buffer.length < start + length) return;
          onMessage(buffer.subarray(start, start + length).toString("utf8"));
          buffer = buffer.subarray(start + length);
          continue;
        }
      }
      if (nl < 0) {
        if (buffer.length > MAX_STDIN_BUFFER) {
          onJunk("frame exceeds " + MAX_STDIN_BUFFER + " bytes without a newline; dropping it");
          buffer = Buffer.alloc(0);
        }
        return;
      }
      const line = buffer.subarray(0, nl).toString("utf8").trim();
      buffer = buffer.subarray(nl + 1);
      if (!line) continue;
      if (line.startsWith("{") || line.startsWith("[")) onMessage(line);
      else onJunk(line);
    }
  };
}

function writeFrame(message: string): void {
  // MCP's stdio transport is newline-delimited JSON — no LSP headers. DSH (and
  // every other MCP client) parses one JSON object per line, so writing
  // "Content-Length: n\r\n\r\n{...}" made the handshake unreadable.
  process.stdout.write(message + "\n");
}

function okFrame(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function errorFrame(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

/** A failed tool call as a result, not a protocol error: the model can read it. */
function toolErrorFrame(id: unknown, text: string): Record<string, unknown> {
  return okFrame(id, { content: [{ type: "text", text }], isError: true });
}

function initializeResult(params: Record<string, unknown>): Record<string, unknown> {
  // Echo a revision only when it is one this bridge implements. The offline
  // answer must be byte-compatible with the extension's, or a client that
  // renegotiates on reconnect would see two different servers.
  const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
  const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION;
  return {
    protocolVersion: negotiated,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    instructions:
      "VS Code semantic backend. Prefer get_diagnostics over running a compiler, get_symbol_info over reading whole files, " +
      "and propose_edit over blind writes when a human is watching. " +
      "When VS Code is closed, tool calls start it on this folder automatically (unless --spawn never).",
  };
}

function offlineCatalog(groups?: ToolGroup[]): Array<Record<string, unknown>> {
  const entries = typeof __VSAB_CATALOG__ === "undefined" || !Array.isArray(__VSAB_CATALOG__) ? [] : __VSAB_CATALOG__;
  if (!entries.length) {
    console.error("[vsab] no build-time tool catalog available; tools/list is empty until VS Code answers");
    return [];
  }
  return catalogToolsList(entries, groups);
}

function ensureOptions(opts: Options): EnsureOptions {
  return {
    spawnMode: opts.spawn,
    timeoutMs: opts.spawnTimeoutMs,
    reuseWindow: opts.reuseWindow,
    log: (msg) => console.error(msg),
  };
}

interface RpcResponse {
  result?: unknown;
  error?: { code?: number; message?: string };
}

/**
 * The `mcp` command: a local JSON-RPC front end that forwards to the editor.
 *
 * Splitting the two roles is what makes the on-demand start possible — the
 * handshake never depends on the editor being open, so the client always gets a
 * tool list and only pays the launch cost when it actually uses a tool.
 */
async function runMcp(opts: Options): Promise<void> {
  const workspace = path.resolve(opts.workspace);
  const channel = pipePath(workspace);
  const backend = new Backend(channel, workspace, ensureOptions(opts));
  let warmedUp = false;

  const warmUp = (): void => {
    if (warmedUp) return;
    warmedUp = true;
    void backend
      .ensure()
      .then((outcome) => {
        if (outcome.state === "spawned") console.error("[vsab] VS Code started for " + workspace);
      })
      .catch((err: Error) => console.error("[vsab] " + err.message));
  };

  const forward = async (id: unknown, method: string, params: Record<string, unknown>, asTool: boolean): Promise<Record<string, unknown>> => {
    try {
      const response: RpcResponse = await backend.request(String(id ?? ""), method, params, BACKEND_TIMEOUT_MS);
      if (response.error) {
        const message = response.error.message ?? "backend error";
        return asTool ? toolErrorFrame(id, message) : errorFrame(id, response.error.code ?? -32603, message);
      }
      return okFrame(id, response.result);
    } catch (err) {
      const message = (err as Error).message;
      return asTool ? toolErrorFrame(id, "vsab: " + message) : errorFrame(id, -32603, message);
    }
  };

  const handle = async (item: unknown): Promise<unknown> => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return errorFrame(null, -32600, "invalid request: expected an object");
    }
    const message = item as { id?: unknown; method?: unknown; params?: unknown };
    const id = message.id;
    const answer = id !== undefined && id !== null;
    const method = typeof message.method === "string" ? message.method : "";
    const params = (typeof message.params === "object" && message.params !== null ? message.params : {}) as Record<string, unknown>;

    if (!method) return answer ? errorFrame(id, -32600, "invalid request: missing method") : undefined;

    switch (method) {
      case "initialize":
        if (opts.spawn === "always") warmUp();
        return answer ? okFrame(id, initializeResult(params)) : undefined;

      case "notifications/initialized":
        return undefined;

      case "notifications/cancelled":
        // Pass it on so the extension aborts real work instead of only dropping
        // the response; the pending forward is settled by the backend itself.
        backend.notify(method, params);
        return undefined;

      case "ping":
        if (backend.connected) return answer ? forward(id, method, params, false) : undefined;
        return answer ? okFrame(id, {}) : undefined;

      case "tools/list":
        // The live editor wins (it knows the user's group settings); the
        // build-time catalog keeps the client's tool list populated when VS Code
        // is closed, so it never sees an empty menu and drops the server.
        if (await backend.tryConnect()) return answer ? forward(id, method, params, false) : undefined;
        return answer ? okFrame(id, { tools: offlineCatalog(opts.groups) }) : undefined;

      case "tools/call": {
        // This is the only place that pays for launching the editor.
        try {
          const outcome = await backend.ensure();
          if (outcome.state === "spawned") console.error("[vsab] VS Code started for " + workspace);
        } catch (err) {
          return answer ? toolErrorFrame(id, "vsab: " + (err as Error).message) : undefined;
        }
        // Request-level approval mode rides along with the forwarded frame: the
        // extension reads payload.approvalMode before its own setting, so a stdio
        // server started with --approval-mode can write in bulk without the client
        // having to touch `vsab.security.approvalMode`.
        const withMode =
          opts.approvalMode && params && typeof params === "object"
            ? { ...(params as Record<string, unknown>), approvalMode: opts.approvalMode }
            : params;
        return answer ? forward(id, method, withMode, true) : undefined;
      }

      default:
        if (backend.connected) return answer ? forward(id, method, params, false) : undefined;
        return answer ? errorFrame(id, -32601, "method not found: " + method) : undefined;
    }
  };

  /** One stdin frame may be a single message or a batch. */
  const dispatch = async (json: string): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (err) {
      writeFrame(JSON.stringify(errorFrame(null, -32700, "parse error: " + (err as Error).message)));
      return;
    }
    if (Array.isArray(parsed)) {
      if (!parsed.length) {
        writeFrame(JSON.stringify(errorFrame(null, -32600, "invalid request: empty batch")));
        return;
      }
      // One bad entry must not lose the other answers in the batch.
      const responses: unknown[] = [];
      for (const entry of parsed) {
        const response = await handle(entry);
        if (response !== undefined) responses.push(response);
      }
      if (responses.length) writeFrame(JSON.stringify(responses));
      return;
    }
    const response = await handle(parsed);
    if (response !== undefined) writeFrame(JSON.stringify(response));
  };

  const push = frameReader(
    (json) => {
      // Frames are handled concurrently so a slow tool call cannot block the
      // handshake or a cancellation, which is what a serial queue would do.
      void dispatch(json);
    },
    (line) => console.error("[vsab] ignoring unparsable input line: " + line.slice(0, 120)),
  );

  process.stdin.on("data", (chunk: Buffer) => push(chunk));
  process.stdin.on("end", () => {
    backend.dispose();
    process.exit(0);
  });

  const shutdown = (): void => {
    backend.dispose();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/** Connect (launching VS Code when allowed) and issue one request. */
async function rpcOnce(opts: Options, method: string, params: Record<string, unknown>, timeoutMs = PROBE_TIMEOUT_MS): Promise<RpcResponse> {
  const workspace = path.resolve(opts.workspace);
  const backend = new Backend(pipePath(workspace), workspace, ensureOptions(opts));
  try {
    const outcome = await backend.ensure();
    if (outcome.state === "spawned") console.error("[vsab] VS Code started: " + outcome.command);
    return await backend.request(1, method, params, timeoutMs);
  } finally {
    backend.dispose();
  }
}

/** Quote a YAML scalar only when it needs quoting (Windows paths carry a colon). */
function yamlScalar(value: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(value) ? value : "'" + value.replace(/'/g, "''") + "'";
}

/**
 * Print a ready-to-paste client entry for THIS install and workspace, so nobody
 * has to hand-copy the extension path or guess the workspace argument.
 * stdout carries only the config (safe to redirect); hints go to stderr.
 */
function printConfig(opts: Options): void {
  const cliPath = path.resolve(__filename);
  const workspace = path.resolve(opts.workspace);
  const args = [cliPath, "mcp", "--workspace", workspace, "--spawn", opts.spawn];
  if (opts.format === "json") {
    console.log(JSON.stringify({ mcpServers: { [opts.serverName]: { command: process.execPath, args } } }, null, 2));
  } else {
    console.log([
      "- id: vsab-bridge",
      // The row MUST name the in-box MCP client plugin; without it the loader has
      // no plugin to mount and the row is silently ignored.
      "  name: \"@deepseek-ai/dsh-mcp-client\"",
      "  disabled: false",
      "  config:",
      "    serverName: " + yamlScalar(opts.serverName),
      "    transport: stdio",
      "    command: " + yamlScalar(process.execPath),
      "    args:",
      ...args.map((a) => "      - " + yamlScalar(a)),
      "    toolCallTimeoutMs: 120000",
      "    failOnStartupError: false",
      "    reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30000, maxAttempts: 10 }",
    ].join("\n"));
  }
  console.error("[vsab] channel " + pipePath(workspace));
  console.error("[vsab] tools will show up as mcp__" + opts.serverName + "__<ToolName>; VS Code is started on this folder when a tool first needs it (--spawn " + opts.spawn + ").");
}

interface RpcFailure {
  error?: { message?: string; code?: number };
}

/** Print the server's error and exit non-zero instead of reporting success. */
function checkFailure(label: string, response: unknown): void {
  const failure = response as RpcFailure;
  if (failure?.error) {
    console.error(label + " failed: " + (failure.error.message ?? "unknown error"));
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.command === "help") return help();

  if (opts.command === "mcp") {
    await runMcp(opts);
    return;
  }

  if (opts.command === "config") {
    printConfig(opts);
    return;
  }

  if (opts.command === "doctor") {
    const channel = pipePath(path.resolve(opts.workspace));
    console.log("workspace : " + path.resolve(opts.workspace));
    console.log("channel   : " + channel);
    console.log("spawn     : " + opts.spawn + (opts.spawn === "never" ? "" : " (timeout " + opts.spawnTimeoutMs + "ms)"));
    const init = await rpcOnce(opts, "initialize", { protocolVersion: PROTOCOL_VERSION, clientInfo: { name: "vsab-cli", version: SERVER_VERSION } });
    checkFailure("initialize", init);
    const info = (init as { result?: { serverInfo?: { name?: string; version?: string } } }).result?.serverInfo;
    console.log("server    : " + (info ? JSON.stringify(info) : "none (the endpoint answered without serverInfo)"));
    if (!info) process.exit(1);
    const list = (await rpcOnce(opts, "tools/list", {})) as { result?: { tools?: unknown[] } };
    checkFailure("tools/list", list);
    const count = list.result?.tools?.length ?? 0;
    console.log("tools     : " + count + " available");
    if (!count) process.exit(1);
    return;
  }

  if (opts.command === "list") {
    const list = await rpcOnce(opts, "tools/list", {});
    checkFailure("tools/list", list);
    for (const tool of (list as { result?: { tools?: Array<{ name: string; title?: string }> } }).result?.tools ?? []) {
      console.log(tool.name.padEnd(26) + (tool.title ?? ""));
    }
    return;
  }

  const res = (await rpcOnce(opts, "tools/call", {
    name: opts.tool,
    arguments: opts.args,
    ...(opts.approvalMode ? { approvalMode: opts.approvalMode } : {}),
  }, BACKEND_TIMEOUT_MS)) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
    error?: { message?: string };
  };
  if (res.error) {
    console.error("error: " + res.error.message);
    process.exit(1);
  }
  const text = res.result?.content?.map((c) => c.text ?? "").join("\n") ?? "";
  console.log(text);
  process.exit(res.result?.isError ? 1 : 0);
}

main().catch((err) => {
  console.error("[vsab] " + (err as Error).message);
  process.exit(1);
});
