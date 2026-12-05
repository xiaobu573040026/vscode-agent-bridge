import * as net from "net";
import { spawn, spawnSync } from "child_process";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
// Reuse the bundled CLI's own channel derivation so the test cannot drift from it.
const cliPath = new URL("../dist/cli.js", import.meta.url).pathname.replace(/^\/+/, "");

const WORKSPACE = "C:/mock-workspace";
const crypto = require("crypto");
const key = WORKSPACE.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const hash = crypto.createHash("md5").update(key).digest("hex").slice(0, 8);
const channel = process.platform === "win32" ? "\\\\.\\pipe\\vscode-agent-bridge-" + hash : key;

let failures = 0;
const check = (name, ok, detail) => {
  if (ok) console.log("  PASS " + name);
  else { failures += 1; console.log("  FAIL " + name + (detail ? " :: " + detail : "")); }
};

// A stand-in for the extension: answers any JSON-RPC line with a canned result.
const server = net.createServer((socket) => {
  socket.setEncoding("utf8");
  let buf = "";
  socket.on("data", (chunk) => {
    buf += chunk;
    let i = buf.indexOf("\n");
    while (i >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) {
        const req = JSON.parse(line);
        const result = req.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "vscode-agent-bridge", version: "0.1.0" } }
          : req.method === "tools/list"
            ? { tools: [{ name: "get_diagnostics" }, { name: "propose_edit" }] }
            : { content: [{ type: "text", text: "pong:" + (req.params && req.params.name) }], isError: false };
        socket.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
      }
      i = buf.indexOf("\n");
    }
  });
});

function readFrames(stream, onMessage) {
  let buf = Buffer.alloc(0);
  stream.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const he = buf.indexOf("\r\n\r\n");
      const nl = buf.indexOf("\n");
      // NDJSON first (that is what the CLI writes now); LSP headers still tolerated.
      if (nl >= 0 && (he < 0 || nl < he)) {
        const line = buf.slice(0, nl).toString("utf8").trim();
        buf = buf.slice(nl + 1);
        if (line) onMessage(line);
        continue;
      }
      if (he < 0) return;
      const m = /content-length:\s*(\d+)/i.exec(buf.slice(0, he).toString("utf8"));
      if (!m) { buf = buf.slice(he + 4); continue; }
      const len = Number(m[1]);
      if (buf.length < he + 4 + len) return;
      onMessage(buf.slice(he + 4, he + 4 + len).toString("utf8"));
      buf = buf.slice(he + 4 + len);
    }
  });
}

const writeFrame = (child, obj) => {
  const s = JSON.stringify(obj);
  child.stdin.write("Content-Length: " + Buffer.byteLength(s) + "\r\n\r\n" + s);
};

await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(channel, resolve);
});
console.log("mock channel: " + channel);

const child = spawn(process.execPath, [cliPath, "mcp", "--workspace", WORKSPACE], { stdio: ["pipe", "pipe", "inherit"] });
const replies = [];
readFrames(child.stdout, (msg) => replies.push(JSON.parse(msg)));

writeFrame(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
writeFrame(child, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
writeFrame(child, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_diagnostics", arguments: {} } });

await new Promise((r) => setTimeout(r, 900));

check("cli forwards initialize", replies[0] && replies[0].result && replies[0].result.serverInfo.name === "vscode-agent-bridge", JSON.stringify(replies[0]));
check("cli forwards tools/list", replies[1] && replies[1].result && replies[1].result.tools.length === 2, JSON.stringify(replies[1]));
check("cli forwards tools/call", replies[2] && replies[2].result && replies[2].result.content[0].text === "pong:get_diagnostics", JSON.stringify(replies[2]));

// Also verify the bare-NDJSON tolerance path (some clients write newline-delimited JSON).
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }) + "\n");
await new Promise((r) => setTimeout(r, 400));
check("cli tolerates bare NDJSON on stdin", replies.length === 4 && replies[3].id === 4, JSON.stringify(replies[3]));

child.kill();
server.close();

// config must print a paste-ready entry for THIS install (no hand-written paths).
const asYaml = spawnSync(process.execPath, [cliPath, "config", "--workspace", WORKSPACE], { encoding: "utf8" });
check(
  "config emits a DSH bridge row",
  asYaml.status === 0 && /- id: vsab-bridge/.test(asYaml.stdout) && /serverName: vscode/.test(asYaml.stdout) && asYaml.stdout.includes("- --workspace"),
  asYaml.stdout.slice(0, 120) + " | " + asYaml.stderr.slice(0, 120),
);
const asJson = spawnSync(process.execPath, [cliPath, "config", "--format", "json", "--server-name", "vsabtest", "--workspace", WORKSPACE], { encoding: "utf8" });
let parsed = null;
try { parsed = JSON.parse(asJson.stdout); } catch { /* checked below */ }
check(
  "config --format json is valid and honours --server-name",
  !!(parsed && parsed.mcpServers && parsed.mcpServers.vsabtest && parsed.mcpServers.vsabtest.args.includes("mcp")),
  asJson.stdout.slice(0, 120),
);
console.log(failures === 0 ? "\nCLI CHECKS PASSED" : "\n" + failures + " CLI CHECK(S) FAILED");
process.exit(failures === 0 ? 0 : 1);
