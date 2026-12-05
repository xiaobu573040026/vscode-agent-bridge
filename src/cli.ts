#!/usr/bin/env node
/**
 * vscode-agent-bridge CLI.
 *
 * Bridges any stdio MCP client to the extension's per-workspace channel:
 *   vscode-agent-bridge mcp    --workspace <path>   stdio MCP <-> named pipe
 *   vscode-agent-bridge call   <tool> --json '<args>' [--workspace <path>]
 *   vscode-agent-bridge list   [--workspace <path>]
 *   vscode-agent-bridge doctor [--workspace <path>]
 */
import * as net from "net";
import * as path from "path";
import { pipePath } from "./transport/pipe-name";
import { SERVER_VERSION } from "./transport/rpc";

/** Refuse unbounded growth when a client never sends a newline. */
const MAX_STDIN_BUFFER = 8 * 1024 * 1024;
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
  const opts: Options = { command: "help", workspace: process.cwd(), args: {}, format: "yaml", serverName: "vscode" };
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
    } else if (a === "--server-name") {
      opts.serverName = flagValue(argv, ++i, a);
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
    "vscode-agent-bridge " + SERVER_VERSION + " - bridge MCP clients to the VS Code Agent Bridge extension",
    "",
    "Usage:",
    "  vscode-agent-bridge mcp    [--workspace <dir>]           run a stdio MCP server backed by the extension",
    "  vscode-agent-bridge call   <tool> [--json <args>] [--workspace <dir>]",
    "  vscode-agent-bridge list   [--workspace <dir>]",
    "  vscode-agent-bridge doctor [--workspace <dir>]",
    "  vscode-agent-bridge config [--format yaml|json] [--server-name <name>] [--workspace <dir>]",
    "                                                            print a ready-to-paste client entry",
    "                                                            (yaml = DSH profile bridge row, json = mcpServers)",
    "",
    "The workspace defaults to the current directory. It must match the folder that is open in VS Code,",
    "because the channel name is derived from the folder path.",
  ].join("\n"));
}

function connect(channel: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(channel);
    const onError = (err: Error) => {
      socket.destroy();
      reject(new Error(
        "cannot reach VS Code at " + channel + ": " + err.message + "\n" +
        "Checklist: the window is open, the extension is enabled, and --workspace matches that folder.",
      ));
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.off("error", onError);
      resolve(socket);
    });
  });
}

/** Split a stream into NDJSON lines. */
function lineReader(onLine: (line: string) => void): (chunk: string) => void {
  let buffer = "";
  return (chunk: string) => {
    buffer += chunk;
    let i = buffer.indexOf("\n");
    while (i >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line) onLine(line);
      i = buffer.indexOf("\n");
    }
  };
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

async function runMcp(opts: Options): Promise<void> {
  const channel = pipePath(path.resolve(opts.workspace));
  const socket = await connect(channel);
  socket.setEncoding("utf8");
  socket.on("data", lineReader((line) => writeFrame(line)));

  let stdinEnded = false;
  socket.on("close", () => {
    if (!stdinEnded) {
      // The client did not hang up; VS Code did. Exit non-zero so the MCP host
      // reconnects instead of believing the bridge shut down cleanly.
      console.error("[vsab] channel closed while stdin is still open (VS Code window closed or extension stopped)");
      process.exit(1);
    }
    process.exit(0);
  });
  socket.on("error", (err) => {
    console.error("[vsab] channel error: " + err.message);
    process.exit(1);
  });

  const push = frameReader(
    (json) => socket.write(json + "\n"),
    (line) => console.error("[vsab] ignoring unparsable input line: " + line.slice(0, 120)),
  );
  process.stdin.on("data", (chunk: Buffer) => push(chunk));
  process.stdin.on("end", () => {
    stdinEnded = true;
    socket.end();
  });
}

async function rpcOnce(opts: Options, method: string, params: Record<string, unknown>): Promise<unknown> {
  const channel = pipePath(path.resolve(opts.workspace));
  const socket = await connect(channel);
  socket.setEncoding("utf8");
  const id = 1;
  try {
    return await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout;
      const finish = (act: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        act();
      };
      timer = setTimeout(
        () => finish(() => reject(new Error("timed out after 60000ms waiting for " + method + " on " + channel))),
        60000,
      );
      socket.on("data", lineReader((line) => {
        try {
          const msg = JSON.parse(line) as { id?: number };
          if (msg.id === id) finish(() => resolve(msg));
        } catch {
          /* not our response */
        }
      }));
      // Without these, a reset surfaces as an unhandled 'error' event (EPIPE)
      // and a clean FIN leaves the process printing "timed out" 60s later.
      socket.on("error", (err) => finish(() => reject(new Error("channel error: " + err.message))));
      socket.on("close", () =>
        finish(() => reject(new Error("channel closed before " + method + " answered (is the VS Code window still open on this folder?)"))),
      );
      socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (err) => {
        if (err) finish(() => reject(err));
      });
    });
  } finally {
    socket.destroy();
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
  const args = [cliPath, "mcp", "--workspace", workspace];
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
  console.error("[vsab] tools will show up as mcp__" + opts.serverName + "__<ToolName>; the VS Code window must stay open on this folder.");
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
    const init = await rpcOnce(opts, "initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "vsab-cli", version: SERVER_VERSION } });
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

  const res = (await rpcOnce(opts, "tools/call", { name: opts.tool, arguments: opts.args })) as {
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
