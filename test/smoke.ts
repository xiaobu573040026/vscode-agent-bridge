import * as net from "net";
import { Store } from "../src/core/store";
import { ToolRegistry, clipResult, dangerousCommandReason } from "../src/core/registry";
import { allTools } from "../src/tools/index";
import { bindTerminalService } from "../src/tools/run";
import { TerminalService } from "../src/services/terminal";
import { PipeServer } from "../src/transport/pipe";
import { pipePath } from "../src/transport/pipe-name";
import { HttpServer } from "../src/transport/http";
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

  constructor(private channelName: string = channel) {}

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.channelName, () => resolve());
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
  const clipped = clipResult("A".repeat(50000), 40000);
  check("clipResult keeps a head and a tail and says how much it dropped", clipped.length < 50000 && clipped.includes("已截断") && clipped.includes("不要重跑"), "len=" + clipped.length);
  check("clipResult leaves a short result untouched", clipResult("small", 40000) === "small");
  const blockedCommands = ["rm -rf /tmp/x", "format C:", "git push --force origin main", "taskkill /f /pid 1", "Remove-Item -Recurse -Force C:\\x", "adb shell rm -rf /sdcard/x", "dd if=/dev/zero of=/dev/sda"];
  check("dangerous commands are recognised", blockedCommands.every((c) => !!dangerousCommandReason(c)), blockedCommands.map((c) => c + "=>" + (dangerousCommandReason(c) ?? "MISSED")).join(" | "));
  const safeCommands = ["git status", "npm run build", "rm -rf build", "format-doc.ts", "dotnet test"];
  check("ordinary commands are not hard-gated", safeCommands.every((c) => !dangerousCommandReason(c)), safeCommands.filter((c) => dangerousCommandReason(c)).join(","));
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
  // Bump this when a tool is added: it is the cheap guard against a tool that is
  // written but never registered in allTools.
  // Not a fixed number: a hard count turns every new tool into a test edit, and a
  // stale constant hides a tool that silently failed to register.
  check("tools/list returns every registered tool", tools.length === allTools.length && allTools.length >= 51, "got " + tools.length + " of " + allTools.length);
  check("all tools expose object inputSchema", tools.every((t) => t.inputSchema.type === "object"));
  const expectedNames = [
    "get_diagnostics",
    "get_symbol_info",
    "propose_edit",
    "execute_command",
    "run_and_check",
    "debug_start",
    // v0.3.0 symbol/git tier
    "get_diagnostics_for_symbol",
    "restart_language_server",
    "get_git_diff",
    "get_blame",
    "list_conflicts",
    "replace_symbol_body",
    "insert_after_symbol",
    "insert_before_symbol",
    "copy_file",
  ];
  check("expected tool names present", expectedNames.every((n) => names.includes(n)), expectedNames.filter((n) => !names.includes(n)).join(",") || "all present");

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
  const nullArgs = (await client.request("tools/call", { name: "get_symbol_info", arguments: { file: null, line: 1 } })) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  check(
    "a required argument sent as null is rejected too",
    nullArgs.result?.isError === true && (nullArgs.result?.content?.[0]?.text ?? "").includes("null"),
    JSON.stringify(nullArgs).slice(0, 200),
  );

  const escape = (await client.request("tools/call", { name: "read_file_range", arguments: { file: "C:/windows/win.ini" } })) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  check("workspaceOn-only guard allows absolute path when disabled", escape.result !== undefined);

  // A protocol version we do not implement must not be echoed back verbatim.
  const initOld = (await client.request("initialize", { protocolVersion: "1999-01-01" })) as { result?: { protocolVersion?: string } };
  check("initialize falls back to a supported protocol version", initOld.result?.protocolVersion === "2025-06-18", JSON.stringify(initOld));

  // An internal error must carry the request id, otherwise the caller waits forever.
  const throwChannel = "\\\\.\\pipe\\vsab-smoke-throw-" + process.pid;
  const throwingHost = {
    registry: { call: () => { throw new Error("boom"); }, listTools: () => [], enabled: () => [], all: () => [] },
    groups: () => groups,
    makeContext: () => ({ client: "t", requireApproval: async () => true, log: () => {} }),
  } as unknown as typeof host;
  const throwServer = new PipeServer(throwChannel, throwingHost, () => {});
  await throwServer.start();
  const throwClient = new Client(throwChannel);
  await throwClient.connect();
  const boom = (await throwClient.request("tools/call", { name: "x" })) as { id?: number; error?: { code?: number } };
  check("internal error keeps the request id", boom.id === 1 && boom.error?.code === -32603, JSON.stringify(boom));
  throwClient.close();
  await throwServer.stop();

  const stats = store.statsSnapshot();
  check("store recorded calls", Object.keys(stats).length >= 5 && store.totalCalls() >= 6, JSON.stringify(stats).slice(0, 200));

  const pipeName = pipePath(ROOT);
  check("pipe path is stable for same workspace", pipeName === pipePath(ROOT + "/"), pipeName);
  // The `c:/` vs `C:/` half only holds where the filesystem folds case; on Linux
  // those are two different folders, so only the separator/trailing-slash part is
  // shared behaviour.
  check(
    process.platform === "linux" ? "pipe path ignores a trailing separator" : "pipe path ignores separators",
    process.platform === "linux"
      ? pipePath("/mock-workspace/") === pipePath("/mock-workspace")
      : pipePath("c:/mock-workspace/") === pipePath("C:/mock-workspace"),
    pipePath("c:/mock-workspace/"),
  );
  // Case folding is a Windows-only concern: on Linux /home/u/Repo and /home/u/repo
  // are different folders and must not share a channel.
  check(
    process.platform === "linux" ? "pipe path keeps case on a case-sensitive file system" : "pipe path folds case on Windows",
    process.platform === "linux"
      ? pipePath("/mock-workspace/Repo") !== pipePath("/mock-workspace/repo")
      : pipePath("c:\\mock-workspace") === pipePath("C:/MOCK-WORKSPACE"),
    process.platform + " " + pipePath("c:\\mock-workspace") + " " + pipePath("C:/MOCK-WORKSPACE"),
  );

  // A second bridge for the same folder must refuse to start instead of stealing
  // the channel from the live one.
  const duplicate = new PipeServer(channel, host, () => {});
  let duplicateError = "";
  try {
    await duplicate.start();
  } catch (err) {
    duplicateError = (err as Error).message;
  }
  await duplicate.stop().catch(() => undefined);
  check("pipe refuses a second instance on a live channel", duplicateError.includes("another bridge instance is already listening"), duplicateError || "no error");

  // A frame larger than the buffer cap must be answered and dropped, not buffered
  // forever (that used to grow memory without bound and wedge the connection).
  const raw = await new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect(channel, () => resolve(socket));
    socket.once("error", reject);
  });
  const oversizedFrame = JSON.stringify({ jsonrpc: "2.0", id: 31, method: "ping", params: { pad: "x".repeat(8 * 1024 * 1024 + 16) } });
  const rawReply = await new Promise<string>((resolve) => {
    let text = "";
    raw.setEncoding("utf8");
    const settle = () => resolve(text);
    raw.on("data", (chunk: string) => {
      text += chunk;
      if (text.includes("\n")) settle();
    });
    raw.on("close", settle);
    raw.on("error", settle);
    setTimeout(settle, 5000).unref();
    raw.write(oversizedFrame + "\n");
  });
  raw.destroy();
  check("pipe rejects an oversized frame with -32700", rawReply.includes("-32700"), rawReply.slice(0, 120) || "no reply");

  // HTTP transport: oversize bodies must answer instead of hanging, and a
  // browser origin without a token must be refused (local tools are dangerous).
  const nodeHttp = await import("http");
  const httpServer = new HttpServer({ port: 0 }, host, () => {});
  await httpServer.start();
  const port = httpServer.port;
  const post = (
    body: string,
    headers: Record<string, string> = {},
    keepAlive = true,
    target = port,
  ): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> =>
    new Promise((resolve) => {
      // A hanging request must fail the assertion, not freeze the suite.
      const timer = setTimeout(() => finish({ status: -1, body: "client timed out after 5000ms", headers: {} }), 5000);
      let done = false;
      const finish = (value: { status: number; body: string; headers: Record<string, string | string[] | undefined> }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const req = nodeHttp.request(
        {
          host: "127.0.0.1",
          port: target,
          path: "/mcp",
          method: "POST",
          agent: keepAlive ? undefined : new nodeHttp.Agent({ keepAlive: false }),
          headers: { "content-type": "application/json", ...headers },
        },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => (data += c));
          res.on("end", () => finish({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
        },
      );
      req.on("error", (err) => finish({ status: 0, body: err.message, headers: {} }));
      req.end(body);
    });

  const oversized = await post(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping", params: { pad: "x".repeat(9 * 1024 * 1024) } }));
  check("http answers oversize bodies with 413", oversized.status === 413, oversized.status + " " + oversized.body.slice(0, 120));
  const malformed = await post("{not json", {}, false);
  check("http answers malformed JSON with 400", malformed.status === 400 && malformed.body.includes("-32700"), malformed.status + " " + malformed.body.slice(0, 120));
  const crossOrigin = await post(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" }), { origin: "https://evil.example" });
  check("http refuses cross-origin calls without a token", crossOrigin.status === 403, crossOrigin.status + " " + crossOrigin.body.slice(0, 120));
  // Without the header the browser reports only an opaque CORS failure and the
  // "set vsab.http.token" hint never reaches the human.
  check(
    "http refused cross-origin call still carries CORS headers",
    crossOrigin.headers["access-control-allow-origin"] === "https://evil.example",
    JSON.stringify(crossOrigin.headers),
  );
  const plainPing = await post(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }), {}, false);
  check("http serves non-browser clients", plainPing.status === 200 && plainPing.body.includes("result"), plainPing.status + " " + plainPing.body.slice(0, 120));

  // Regression: a refused request used to leave unread bytes on the socket, so the
  // NEXT request a keep-alive client sent on that very socket hung forever.
  const agent = new nodeHttp.Agent({ keepAlive: true, maxSockets: 1 });
  const withAgent = (body: string, headers: Record<string, string>) =>
    new Promise<{ status: number; body: string }>((resolve) => {
      const timer = setTimeout(() => resolve({ status: -1, body: "client timed out after 5000ms" }), 5000);
      const req = nodeHttp.request(
        { host: "127.0.0.1", port, path: "/mcp", method: "POST", agent, headers: { "content-type": "application/json", ...headers } },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (data += chunk));
          res.on("end", () => {
            clearTimeout(timer);
            resolve({ status: res.statusCode ?? 0, body: data });
          });
        },
      );
      req.on("error", (err) => {
        clearTimeout(timer);
        resolve({ status: 0, body: err.message });
      });
      req.end(body);
    });
  const refused = await withAgent(JSON.stringify({ jsonrpc: "2.0", id: 20, method: "ping" }), { origin: "https://evil.example" });
  const afterRefusal = await withAgent(JSON.stringify({ jsonrpc: "2.0", id: 21, method: "ping" }), {});
  const reused = await withAgent(JSON.stringify({ jsonrpc: "2.0", id: 22, method: "ping" }), {});
  agent.destroy();
  check("http stays usable after a refused request", refused.status === 403 && afterRefusal.status === 200, refused.status + "/" + afterRefusal.status + " " + afterRefusal.body.slice(0, 120));
  check("http keeps keep-alive sessions working", reused.status === 200 && reused.body.includes("result"), reused.status + " " + reused.body.slice(0, 120));
  await httpServer.stop();

  // A configured token is the one way a browser page may reach the tools.
  const secured = new HttpServer({ port: 0, token: "s3cret" }, host, () => {});
  await secured.start();
  const unauth = await post(JSON.stringify({ jsonrpc: "2.0", id: 30, method: "ping" }), {}, false, secured.port);
  const authed = await post(JSON.stringify({ jsonrpc: "2.0", id: 31, method: "ping" }), { authorization: "Bearer s3cret" }, false, secured.port);
  await secured.stop();
  check("http demands a token when one is configured", unauth.status === 401, unauth.status + " " + unauth.body.slice(0, 120));
  check("http accepts the configured token", authed.status === 200 && authed.body.includes("result"), authed.status + " " + authed.body.slice(0, 120));

  // An internal error must still carry the id, otherwise the caller waits for its
  // own timeout instead of failing fast.
  const throwingHttp = new HttpServer({ port: 0 }, throwingHost, () => {});
  await throwingHttp.start();
  const failed = await post(
    JSON.stringify({ jsonrpc: "2.0", id: 40, method: "tools/call", params: { name: "x", arguments: {} } }),
    {},
    false,
    throwingHttp.port,
  );
  await throwingHttp.stop();
  check("http keeps the request id on internal errors", failed.status >= 400 && failed.body.includes('"id":40'), failed.status + " " + failed.body.slice(0, 120));

  // A single response above the write-buffer threshold must still be delivered:
  // it used to be read as "the client stopped reading" and the channel was cut.
  const bigChannel = "\\\\.\\pipe\\vsab-smoke-big-" + process.pid;
  const bigHost = {
    registry: {
      call: async () => ({ text: "y".repeat(9 * 1024 * 1024), isError: false }),
      listTools: () => [],
      enabled: () => [],
      all: () => [],
    },
    groups: () => groups,
    makeContext: () => ({ client: "big", requireApproval: async () => true, log: () => {} }),
  } as unknown as typeof host;
  const bigServer = new PipeServer(bigChannel, bigHost, () => {});
  await bigServer.start();
  const bigClient = new Client(bigChannel);
  await bigClient.connect();
  const big = (await bigClient.request("tools/call", { name: "big" })) as { result?: { content?: Array<{ text?: string }> } };
  const bigText = big.result?.content?.[0]?.text ?? "";
  check("pipe delivers a 9MB response instead of dropping the client", bigText.length === 9 * 1024 * 1024, "got " + bigText.length);
  bigClient.close();
  await bigServer.stop();

  // stop() arriving while start() is still pending used to leave an orphan
  // listener, which then blocked every later start for this folder.
  const raceChannel = "\\\\.\\pipe\\vsab-smoke-race-" + process.pid;
  const racer = new PipeServer(raceChannel, host, () => {});
  const racing = racer.start();
  const stopping = racer.stop();
  await Promise.allSettled([racing, stopping]);
  const afterRace = new PipeServer(raceChannel, host, () => {});
  let raceError = "";
  try {
    await afterRace.start();
  } catch (err) {
    raceError = (err as Error).message;
  }
  await afterRace.stop().catch(() => undefined);
  check("stop during start leaves no orphan listener", raceError === "", raceError || "ok");

  // One throwing entry must not take the valid responses of the same batch down.
  const batchChannel = "\\\\.\\pipe\\vsab-smoke-batch-" + process.pid;
  const batchServer = new PipeServer(batchChannel, throwingHost, () => {});
  await batchServer.start();
  const batchReply = await new Promise<string>((resolve) => {
    let text = "";
    const socket = net.connect(batchChannel, () => {
      socket.write(
        JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "x" } },
          { jsonrpc: "2.0", id: 3, method: "ping" },
        ]) + "\n",
      );
    });
    socket.setEncoding("utf8");
    const settle = () => resolve(text);
    socket.on("data", (chunk: string) => {
      text += chunk;
      if (text.includes("\n")) settle();
    });
    socket.on("close", settle);
    socket.on("error", settle);
    setTimeout(settle, 5000).unref();
  });
  let batchIds: unknown[] = [];
  try {
    batchIds = (JSON.parse(batchReply.split("\n")[0]) as Array<{ id?: unknown }>).map((m) => m.id);
  } catch {
    /* reported below */
  }
  await batchServer.stop().catch(() => undefined);
  check("a failing batch entry keeps the other responses", [1, 2, 3].every((id) => batchIds.includes(id)), JSON.stringify(batchIds));

  // read_file_range must cap one response; an unbounded read could exceed any
  // frame budget and (before the fix) cut the whole channel.
  (mock as unknown as { __writeMockFile(p: string, t: string): void }).__writeMockFile(ROOT + "/big.txt", "z".repeat(1200 * 1024));
  const capped = (await client.request("tools/call", { name: "read_file_range", arguments: { file: "big.txt" } })) as {
    result?: { content?: Array<{ text?: string }> };
  };
  let cappedParsed: { truncated?: boolean; note?: string } = {};
  try {
    cappedParsed = JSON.parse(capped.result?.content?.[0]?.text ?? "{}") as { truncated?: boolean };
  } catch {
    /* reported below */
  }
  check("read_file_range caps one response at 1MB", cappedParsed.truncated === true, JSON.stringify(cappedParsed).slice(0, 160));
  // A file written outside the editor keeps the stale buffer and still reports
  // isDirty=false. read_file_range must say the buffer is old, and revert_file must
  // be able to reload it, or an agent patches text that no longer exists on disk.
  const mockApi = mock as unknown as {
    __writeMockFile(p: string, t: string): void;
    __freezeMockDoc(p: string, t: string): void;
  };
  mockApi.__writeMockFile(ROOT + "/drift.txt", "alpha\nkeep\n");
  const baseline = (await client.request("tools/call", { name: "read_file_range", arguments: { file: "drift.txt" } })) as {
    result?: { content?: Array<{ text?: string }> };
  };
  let baselineJson: { diskChanged?: boolean } = {};
  try { baselineJson = JSON.parse(baseline.result?.content?.[0]?.text ?? "{}") as { diskChanged?: boolean }; } catch { /* reported below */ }
  check("first read of an untouched file is not flagged as stale", baselineJson.diskChanged === false, JSON.stringify(baselineJson).slice(0, 200));

  mockApi.__freezeMockDoc(ROOT + "/drift.txt", "alpha\nkeep\n");
  mockApi.__writeMockFile(ROOT + "/drift.txt", "beta\nkeep\n");
  const staleRead = (await client.request("tools/call", { name: "read_file_range", arguments: { file: "drift.txt" } })) as {
    result?: { content?: Array<{ text?: string }> };
  };
  let staleJson: { diskChanged?: boolean; note?: string } = {};
  try { staleJson = JSON.parse(staleRead.result?.content?.[0]?.text ?? "{}") as { diskChanged?: boolean; note?: string }; } catch { /* reported below */ }
  check(
    "read_file_range flags an edit made outside the editor",
    staleJson.diskChanged === true && (staleJson.note ?? "").includes("revert_file"),
    JSON.stringify(staleJson).slice(0, 240),
  );

  const reverted = (await client.request("tools/call", { name: "revert_file", arguments: { file: "drift.txt" } })) as {
    result?: { content?: Array<{ text?: string }> };
  };
  check("revert_file reports a reload", (reverted.result?.content?.[0]?.text ?? "").includes("\"reverted\": true"), (reverted.result?.content?.[0]?.text ?? "").slice(0, 200));
  const afterRevert = (await client.request("tools/call", { name: "read_file_range", arguments: { file: "drift.txt" } })) as {
    result?: { content?: Array<{ text?: string }> };
  };
  const afterText = afterRevert.result?.content?.[0]?.text ?? "";
  check("after revert the buffer matches the disk", afterText.includes("beta"), afterText.slice(0, 200));

  client.close();
  await server.stop();

  console.log(failures === 0 ? "\nALL CHECKS PASSED" : "\n" + failures + " CHECK(S) FAILED");
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("smoke test crashed:", err);
  process.exit(1);
});
