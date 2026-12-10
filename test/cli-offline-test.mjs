/**
 * Offline behaviour of `vsab mcp`: the bridge must stay useful, and must never
 * touch the desktop, while no editor is listening.
 *
 * These checks are the regression fence for "VS Code is closed, so every
 * mcp__vscode__* tool disappeared and the client dropped the server".
 */
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import * as path from "path";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(here, "..", "dist", "cli.js");
const MISSING = process.platform === "win32" ? "C:/no-such-workspace-vsab" : "/no-such-workspace-vsab";

let failures = 0;
function check(name, ok, detail) {
  if (ok) {
    console.log("  PASS " + name);
    return;
  }
  failures++;
  console.log("  FAIL " + name + " :: " + (detail ?? ""));
}

/**
 * Drive one `vsab mcp` process: write the given requests, then collect every
 * reply that arrives before the timer runs out.
 */
function runMcp(extraArgs, messages, waitMs) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [cliPath, "mcp", "--workspace", MISSING, ...extraArgs], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const replies = [];
    const stderr = [];
    let buffer = "";
    let firstReplyAt = 0;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) {
          try {
            replies.push(JSON.parse(line));
            if (!firstReplyAt) firstReplyAt = Date.now();
          } catch {
            stderr.push("unparsable stdout: " + line.slice(0, 120));
          }
        }
        index = buffer.indexOf("\n");
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    for (const message of messages) child.stdin.write(JSON.stringify(message) + "\n");
    const timer = setTimeout(() => {
      child.removeAllListeners("exit");
      child.kill();
      resolve({ replies, stderr: stderr.join(""), elapsed: Date.now() - startedAt, firstReplyMs: firstReplyAt ? firstReplyAt - startedAt : -1 });
    }, waitMs);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve({ replies, stderr: stderr.join(""), elapsed: Date.now() - startedAt, firstReplyMs: firstReplyAt ? firstReplyAt - startedAt : -1 });
    });
  });
}

const handshake = await runMcp(
  ["--spawn", "never"],
  [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "offline-test", version: "0" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  ],
  1200,
);
check("offline initialize answers", handshake.replies[0]?.result?.serverInfo?.name === "vscode-agent-bridge", JSON.stringify(handshake.replies[0]));
check("offline negotiate keeps 2025-06-18", handshake.replies[0]?.result?.protocolVersion === "2025-06-18", JSON.stringify(handshake.replies[0]?.result?.protocolVersion));
check("offline handshake does not wait for an editor", handshake.firstReplyMs >= 0 && handshake.firstReplyMs < 800, String(handshake.firstReplyMs) + "ms");

const offlineTools = handshake.replies[1]?.result?.tools ?? [];
check("offline tools/list serves the inlined catalog", offlineTools.length === 51, String(offlineTools.length) + " tools");
check("offline catalog keeps real tool names", offlineTools.some((tool) => tool.name === "get_diagnostics"), JSON.stringify(offlineTools.map((t) => t.name)));
check("offline catalog hides opt-in collaborate tools", !offlineTools.some((tool) => tool.name === "execute_vscode_command"), JSON.stringify(offlineTools.map((t) => t.name)));
check("offline tools carry an object input schema", offlineTools.every((tool) => tool.inputSchema && tool.inputSchema.type === "object"));

const grouped = await runMcp(["--spawn", "never", "--groups", "sense,collaborate"], [{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }], 900);
const groupedNames = (grouped.replies[0]?.result?.tools ?? []).map((tool) => tool.name);
check("--groups narrows the offline catalog", groupedNames.length === 27, String(groupedNames.length) + " tools");
check("--groups can enable collaborate", groupedNames.includes("execute_vscode_command"), JSON.stringify(groupedNames));

const badGroup = await new Promise((resolve) => {
  const child = spawn(process.execPath, [cliPath, "mcp", "--groups", "nonsense", "--workspace", MISSING], { stdio: ["ignore", "pipe", "pipe"] });
  child.on("exit", (code) => resolve(code));
});
check("an unknown tool group is a usage error", badGroup === 2, String(badGroup));

const call = await runMcp(["--spawn", "never"], [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_diagnostics", arguments: {} } }], 1200);
check("offline tools/call reports isError instead of a protocol error", call.replies[0]?.result?.isError === true, JSON.stringify(call.replies[0]));
check("offline tools/call explains why", /vsab:|bridge/i.test(call.replies[0]?.result?.content?.[0]?.text ?? ""), JSON.stringify(call.replies[0]?.result?.content));

// A workspace that does not exist must fail fast: launching the editor on it
// would pop a dialog and then burn the whole spawn timeout.
const fast = await runMcp(["--spawn", "on-demand"], [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_diagnostics", arguments: {} } }], 2500);
check("a missing workspace fails fast instead of opening an editor", /工作区目录不存在|cannot|no-such-workspace/i.test(fast.replies[0]?.result?.content?.[0]?.text ?? ""), JSON.stringify(fast.replies[0]?.result?.content));

console.log(failures === 0 ? "\nOFFLINE CHECKS PASSED" : "\n" + failures + " OFFLINE CHECK(S) FAILED");
process.exit(failures === 0 ? 0 : 1);
