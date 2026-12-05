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

function parseArgs(argv: string[]): Options {
  const opts: Options = { command: "help", workspace: process.cwd(), args: {}, format: "yaml", serverName: "vscode" };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--workspace" || a === "-w") {
      opts.workspace = argv[++i] ?? opts.workspace;
    } else if (a === "--json" || a === "-j") {
      const raw = argv[++i] ?? "{}";
      try {
        opts.args = JSON.parse(raw) as Record<string, unknown>;
      } catch (err) {
        console.error("invalid --json payload: " + (err as Error).message);
        process.exit(2);
      }
    } else if (a === "--format" || a === "-f") {
      const value = argv[++i] ?? "yaml";
      if (value !== "yaml" && value !== "json") {
        console.error("invalid --format: " + value + " (expected yaml or json)");
        process.exit(2);
      }
      opts.format = value;
    } else if (a === "--server-name") {
      opts.serverName = argv[++i] ?? opts.serverName;
    } else if (a === "--version" || a === "-v") {
      console.log(SERVER_VERSION);
      process.exit(0);
    } else if (a.startsWith("-")) {
      console.error("unknown flag: " + a);
      process.exit(2);
    } else {
      rest.push(a);
    }
  }
  const cmd = rest[0];
  if (cmd === "mcp" || cmd === "call" || cmd === "list" || cmd === "doctor" || cmd === "config") opts.command = cmd;
  if (cmd === "call") {
    opts.tool = rest[1];
    if (!opts.tool) {
      console.error("usage: vscode-agent-bridge call <tool> --json '<args>'");
      process.exit(2);
    }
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

/** Parse LSP-style Content-Length framing coming from an MCP stdio client. */
function frameReader(onMessage: (json: string) => void): (chunk: Buffer) => void {
  let buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        // Tolerate bare NDJSON on stdin too.
        const nl = buffer.indexOf("\n");
        if (nl >= 0 && buffer.slice(0, nl).toString("utf8").trim().startsWith("{")) {
          onMessage(buffer.slice(0, nl).toString("utf8").trim());
          buffer = buffer.slice(nl + 1);
          continue;
        }
        return;
      }
      const header = buffer.slice(0, headerEnd).toString("utf8");
      const match = /content-length:\s*(\d+)/i.exec(header);
      if (!match) {
        buffer = buffer.slice(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (buffer.length < start + length) return;
      onMessage(buffer.slice(start, start + length).toString("utf8"));
      buffer = buffer.slice(start + length);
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
  socket.on("close", () => process.exit(0));
  socket.on("error", (err) => {
    console.error("[vsab] channel error: " + err.message);
    process.exit(1);
  });

  const push = frameReader((json) => socket.write(json + "\n"));
  process.stdin.on("data", (chunk: Buffer) => push(chunk));
  process.stdin.on("end", () => socket.end());
}

async function rpcOnce(opts: Options, method: string, params: Record<string, unknown>): Promise<unknown> {
  const channel = pipePath(path.resolve(opts.workspace));
  const socket = await connect(channel);
  socket.setEncoding("utf8");
  const id = 1;
  const response = new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for " + method)), 60000);
    socket.on("data", lineReader((line) => {
      try {
        const msg = JSON.parse(line) as { id?: number };
        if (msg.id === id) {
          clearTimeout(timer);
          resolve(msg);
        }
      } catch {
        /* ignore */
      }
    }));
  });
  socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  const result = await response;
  socket.destroy();
  return result;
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
    const init = (await rpcOnce(opts, "initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "vsab-cli", version: SERVER_VERSION } })) as {
      result?: { serverInfo?: { name?: string; version?: string } };
    };
    console.log("server    : " + JSON.stringify(init.result?.serverInfo ?? null));
    const list = (await rpcOnce(opts, "tools/list", {})) as { result?: { tools?: unknown[] } };
    console.log("tools     : " + (list.result?.tools?.length ?? 0) + " available");
    return;
  }

  if (opts.command === "list") {
    const list = (await rpcOnce(opts, "tools/list", {})) as { result?: { tools?: Array<{ name: string; title?: string }> } };
    for (const tool of list.result?.tools ?? []) console.log(tool.name.padEnd(26) + (tool.title ?? ""));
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
