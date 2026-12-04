import * as net from "net";
import { Store } from "../src/core/store";
import { ToolRegistry } from "../src/core/registry";
import { allTools } from "../src/tools/index";
import { bindTerminalService } from "../src/tools/run";
import { TerminalService } from "../src/services/terminal";
import { PipeServer } from "../src/transport/pipe";
import { pipePath } from "../src/transport/pipe-name";
import type { ToolContext, ToolGroup } from "../src/core/types";
import * as mock from "vscode";

const ROOT = process.platform === "win32" ? "C:/mock-workspace" : "/mock-workspace";
(mock as unknown as { __writeMockFile(p: string, t: string): void }).__writeMockFile(ROOT + "/a.ts", "line1\nline2\nconst mockSymbol = 1;\nline4\nconst bad: number = \"x\";\n");

const groups: Set<ToolGroup> = new Set(["sense", "edit", "run", "collaborate"]);
const store = new Store(100);
const registry = new ToolRegistry(store);
registry.register(...allTools);
bindTerminalService(new TerminalService());

let failures = 0;
function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    console.log("  PASS " + name);
  } else {
    failures += 1;
    console.log("  FAIL " + name + (detail ? " :: " + detail : ""));
  }
}

const host = {
  registry,
  groups: () => groups,
  makeContext: (client: string): ToolContext => ({
    client,
    requireApproval: async () => true,
    log: (m: string) => console.log("    [log] " + m),
  }),
};

const channel = "\\\\.\\pipe\\vsab-smoke-" + process.pid;

class Client {
  private socket!: net.Socket;
  private buffer = "";
  private pending = new Map<number, (v: unknown) => void>();
  private nextId = 1;

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(channel, () => resolve());
      socket.on("error", reject);
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        this.buffer += chunk;
        let i = this.buffer.indexOf("\n");
        while (i >= 0) {
          const line = this.buffer.slice(0, i).trim();
          this.buffer = this.buffer.slice(i + 1);
          if (line) {
            try {
              const msg = JSON.parse(line) as { id?: number };
              if (msg.id !== undefined) {
                const resolvePending = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                resolvePending?.(msg);
              }
            } catch {
              /* ignore */
            }
          }
          i = this.buffer.indexOf("\n");
        }
      });
      this.socket = socket;
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for " + method)), 5000);
      this.pending.set(id, (v) => {
        clearTimeout(timer);
        resolve(v);
      });
      this.socket.write(payload);
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

async function main(): Promise<void> {
  console.log("pipe channel: " + channel);
  const server = new PipeServer(channel, host, (m) => console.log("  [server] " + m));
  await server.start();

  const client = new Client();
  await client.connect();

  const init = (await client.request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "smoke", version: "0" } })) as {
    result?: { serverInfo?: { name?: string; version?: string }; capabilities?: { tools?: unknown } };
  };
  check("initialize returns serverInfo", init.result?.serverInfo?.name === "vscode-agent-bridge", JSON.stringify(init));
  // Version must come from the manifest, never a copied literal (0.1.1/0.1.2 both regressed here).
  const manifestVersion = (require("../package.json") as { version: string }).version;
  check("serverInfo.version matches package.json", init.result?.serverInfo?.version === manifestVersion, "got " + init.result?.serverInfo?.version + " expected " + manifestVersion);
  check("initialize advertises tools capability", !!init.result?.capabilities?.tools);

  const list = (await client.request("tools/list")) as { result?: { tools?: Array<{ name: string; inputSchema: { type?: string } }> } };
  const tools = list.result?.tools ?? [];
  const names = tools.map((t) => t.name);
  check("tools/list returns every registered tool", tools.length === allTools.length && allTools.length === 24, "got " + tools.length + " expected " + allTools.length);
  check("all tools expose object inputSchema", tools.every((t) => t.inputSchema.type === "object"));
  check("expected tool names present", ["get_diagnostics", "get_symbol_info", "propose_edit", "execute_command", "debug_start"].every((n) => names.includes(n)), names.join(","));

  const diag = (await client.request("tools/call", { name: "get_diagnostics", arguments: {} })) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
  };
  const diagText = diag.result?.content?.[0]?.text ?? "";
  check("get_diagnostics returns diagnostics", diagText.includes("diagnostic(s)") && diagText.includes("mock type error"), diagText.slice(0, 160));
  check("get_diagnostics not marked as error", diag.result?.isError === false);

  const outline = (await client.request("tools/call", { name: "workspace_outline", arguments: { file: "a.ts" } })) as {
    result?: { content?: Array<{ text?: string }> };
  };
  check("workspace_outline handles missing provider", (outline.result?.content?.[0]?.text ?? "").includes("nodes"));

  const read = (await client.request("tools/call", { name: "read_file_range", arguments: { file: "a.ts", startLine: 2, endLine: 3 } })) as {
    result?: { content?: Array<{ text?: string }> };
  };
  const readText = read.result?.content?.[0]?.text ?? "";
  check("read_file_range reads mock file", readText.includes("line2") && readText.includes("const mockSymbol"), readText.slice(0, 160));

  const sym = (await client.request("tools/call", { name: "get_symbol_info", arguments: { file: "a.ts", line: 3, character: 7, kinds: ["definition"] } })) as {
    result?: { content?: Array<{ text?: string }> };
  };
  check("get_symbol_info resolves definition", (sym.result?.content?.[0]?.text ?? "").includes("def.ts"), (sym.result?.content?.[0]?.text ?? "").slice(0, 200));

  const refs = (await client.request("tools/call", { name: "get_references", arguments: { file: "a.ts", line: 3, character: 7 } })) as {
    result?: { content?: Array<{ text?: string }> };
  };
  check("get_references returns hits", (refs.result?.content?.[0]?.text ?? "").includes("use.ts"));

  const ws = (await client.request("tools/call", { name: "list_workspaces", arguments: {} })) as {
    result?: { content?: Array<{ text?: string }> };
  };
  // The channel prefix is platform-specific (named pipe on Windows, unix socket elsewhere),
  // so assert the shape rather than a Windows-only string.
  const wsText = ws.result?.content?.[0]?.text ?? "";
  check("list_workspaces reports channel", wsText.includes("channel") && wsText.includes(ROOT), wsText.slice(0, 200));

  // Multi-root: every folder must expose its own address, otherwise only the first root is reachable.
  const wsJson = JSON.parse(wsText) as { folders?: Array<{ fsPath?: string; channel?: string }> };
  const channels = (wsJson.folders ?? []).map((f) => f.channel);
  check("list_workspaces lists every root", (wsJson.folders ?? []).length >= 2, wsText.slice(0, 200));
  check("each root has a distinct channel", channels.length >= 2 && channels[0] !== channels[1], JSON.stringify(channels));

  const unknown = (await client.request("tools/call", { name: "nope", arguments: {} })) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  check("unknown tool reports isError", unknown.result?.isError === true, JSON.stringify(unknown).slice(0, 200));

  const badArgs = (await client.request("tools/call", { name: "get_symbol_info", arguments: { line: 1 } })) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  check("missing required argument is rejected", badArgs.result?.isError === true && (badArgs.result?.content?.[0]?.text ?? "").includes("required"), JSON.stringify(badArgs).slice(0, 200));

  const escape = (await client.request("tools/call", { name: "read_file_range", arguments: { file: "C:/windows/win.ini" } })) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  check("workspaceOn-only guard allows absolute path when disabled", escape.result !== undefined);

  const stats = store.statsSnapshot();
  check("store recorded calls", Object.keys(stats).length >= 5 && store.totalCalls() >= 6, JSON.stringify(stats).slice(0, 200));

  const pipeName = pipePath(ROOT);
  check("pipe path is stable for same workspace", pipeName === pipePath(ROOT + "/"), pipeName);
  check("pipe path ignores case and separators", pipePath("c:\\mock-workspace") === pipePath("C:/MOCK-WORKSPACE"), pipePath("c:\\mock-workspace"));

  client.close();
  await server.stop();

  console.log(failures === 0 ? "\nALL CHECKS PASSED" : "\n" + failures + " CHECK(S) FAILED");
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("smoke test crashed:", err);
  process.exit(1);
});
