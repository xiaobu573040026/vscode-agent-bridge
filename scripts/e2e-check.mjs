#!/usr/bin/env node
/**
 * 全链路自检：把「40 个工具到底能不能用」压成一条命令。
 *
 * 只跑只读形态（不改工作区、不写文件），写类工具在注释里标明另测。
 * 每个用例是真实的 `dist/cli.js call` 调用 —— 走 CLI → 管道 → 扩展 → 返回，
 * 和 DSH 侧 mcp__vscode__* 是同一条链路，所以它失败时 MCP 那边大概率也坏。
 *
 * 用法：
 *   node scripts/e2e-check.mjs                      # 全部
 *   node scripts/e2e-check.mjs --only get_git_diff   # 单个
 *   node scripts/e2e-check.mjs --workspace D:/x      # 换工作区
 * 退出码 0 = 全部通过。
 */
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const cli = path.join(repo, "dist", "cli.js");

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf("--" + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}
// The workspace defaults to the folder that CONTAINS this repo (two levels up from
// projects/vsab), because that is what VS Code has open and what SYM below is relative
// to. process.cwd() is projects/vsab whenever npm runs this script from the package
// directory, which silently resolved SYM to projects/vsab/projects/vsab/... and made
// get_references/get_blame fail.
const workspace = path.resolve(arg("workspace", path.resolve(repo, "..", "..")));
const only = arg("only", "");
const timeout = Number(arg("timeout", "120000"));

if (!existsSync(cli)) {
  console.error("找不到 " + cli + "，先 npm run build");
  process.exit(2);
}

// A-316 实测：git.ts:342 列 23 是 gitStatus 的声明，350:44 落在 readStatus(root, limit) 的第二个参数里
const SYM = "projects/vsab/src/services/git.ts";
const pos = { file: SYM, line: 342, character: 23 };
const inCall = { file: SYM, line: 350, character: 44 };

/** 只读用例：[工具名, 参数, 期望里的可选断言] */
const CASES = [
  ["list_workspaces", {}],
  ["get_file_info", { file: "projects/vsab/package.json" }],
  ["read_files", { files: [{ file: "projects/vsab/package.json", startLine: 1, endLine: 5 }] }],
  ["read_file_range", { file: "projects/vsab/package.json", startLine: 1, endLine: 5 }],
  ["find_files", { pattern: "**/*.ts", dir: "projects/vsab/src", maxResults: 5 }],
  ["list_directory", { dir: "projects/vsab/src", depth: 1 }],
  ["get_diagnostics", { changedOnly: true }],
  ["get_symbol_info", pos],
  ["get_diagnostics_for_symbol", { file: SYM, symbol: "gitStatus" }],
  ["workspace_outline", { file: SYM }],
  ["search_symbols", { query: "gitStatus", maxResults: 5 }],
  ["search_symbols", { query: "Registry", kind: "Class", maxResults: 5 }],
  ["get_symbol_documentation", { file: SYM, symbol: "gitStatus" }],
  ["get_call_hierarchy", { file: SYM, symbol: "gitStatus", direction: "incoming" }],
  ["get_call_hierarchy", { file: SYM, symbol: "gitStatus", direction: "outgoing" }],
  ["get_signature_help", inCall],
  ["get_document_links", { file: "projects/vsab/README.md" }],
  ["get_changed_files", {}],
  ["code_actions", pos],
  ["get_references", pos],
  ["get_git_diff", { maxChars: 2000 }],
  ["get_blame", { file: SYM, startLine: 342, endLine: 344 }],
  ["get_blame", { file: SYM, symbol: "gitStatus" }],
  ["list_conflicts", {}],
  ["execute_command", { command: 'node -e "console.log(2)"' }],
  ["run_and_check", { command: "echo hi" }],
  // 写类工具（会改工作区，默认不跑）：
  //   create_file / apply_edit / propose_edit / copy_file / rename_file / git_stage /
  //   rename_symbol / replace_symbol_body / insert_before_symbol / insert_after_symbol / revert_file
];


/**
 * 调试链路回归：会真的起一个 node 调试会话（`--debug` 才跑，默认不跑）。
 *
 * 为什么单独一条：调试是唯一「有状态」的能力 —— start 之后才有 threads/stack，
 * 拿不到 frameId 就拿不到 scopes，一步断掉后面全是空数组。当成独立用例会互相依赖失败，
 * 所以按顺序跑并逐条断言关键值（不是「没报错就算过」）。
 */
function syncSleep(ms) {
  spawnSync(process.execPath, ["-e", "setTimeout(()=>{}, " + ms + ")"], { timeout: ms + 8000 });
}

function debugSuite() {
  const target = "work/tmp/e2e-debug-target.mjs";
  writeFileSync(
    path.join(workspace, target),
    ["export function probe(user) {", "  const doubled = user.age * 2;", "  return doubled;", "}", "probe({ age: 21, tag: 'x' });", ""].join("\n"),
  );
  const results = [];
  const run = (name, args, check) => {
    const started = Date.now();
    const proc = spawnSync(
      process.execPath,
      [cli, "call", name, "--json", JSON.stringify(args), "--workspace", workspace],
      { encoding: "utf8", timeout, env: { ...process.env, VSAB_SPAWN: "existing" } },
    );
    const ms = Date.now() - started;
    const out = (proc.stdout || "").trim();
    let parsed = null;
    let ok = proc.status === 0 && out.length > 0 && !/^Error:/.test(out);
    if (ok) {
      try {
        parsed = JSON.parse(out);
      } catch {
        ok = false;
      }
    }
    let why = "";
    if (!ok) why = (out || (proc.stderr || "").trim()).slice(0, 160).replace(/\s+/g, " ");
    else if (check) {
      why = check(parsed);
      if (why) ok = false;
    }
    results.push({ name, args, ok, ms, shape: ok ? "" : why });
    console.log((ok ? "PASS " : "FAIL ") + name.padEnd(24) + (ms + "ms").padStart(8) + "  " + (ok ? "" : why));
    return parsed;
  };

  run("set_breakpoints", { file: target, lines: [2] }, (r) => (r.count === 1 ? "" : "count=" + r.count));
  run("debug_start", { type: "node", program: path.join(workspace, target), noDebug: false }, (r) =>
    r.started ? "" : "未启动：" + JSON.stringify(r).slice(0, 100),
  );
  syncSleep(3000);
  run("debug_threads", {}, (r) => (r.threads && r.threads.length ? "" : "线程为空"));
  const stack = run("debug_stack", { levels: 5 }, (r) => (r.frames?.[0]?.name === "probe" ? "" : "首帧=" + (r.frames?.[0]?.name ?? "无")));
  const frameId = stack?.frames?.[0]?.id;
  const scopes = run("debug_scopes", { frameId }, (r) => (r.scopes && r.scopes.length ? "" : "作用域为空"));
  const ref = scopes?.scopes?.find((s) => Number.isFinite(s.variablesReference))?.variablesReference;
  const vars = run("debug_variables", { variablesReference: ref }, (r) =>
    r.variables?.some((v) => v.name === "user") ? "" : "找不到 user：" + JSON.stringify(r).slice(0, 120),
  );
  const userRef = vars?.variables?.find((v) => v.name === "user")?.variablesReference;
  run("debug_variables", { variablesReference: userRef }, (r) => (r.variables?.some((v) => v.name === "age") ? "" : "user 里没有 age"));
  run("debug_evaluate", { expression: "user.age * 2", frameId }, (r) => (String(r.result) === "42" ? "" : "result=" + r.result));
  run("debug_stop", {}, (r) => (r.stopped ? "" : "未停止"));

  const failed = results.filter((r) => !r.ok);
  console.log("");
  console.log(results.length - failed.length + "/" + results.length + " 通过（调试链路）");
  return failed.length === 0;
}

if (argv.includes("--debug")) {
  process.exit(debugSuite() ? 0 : 1);
}

const picked = only ? CASES.filter(([name]) => name === only) : CASES;
if (!picked.length) {
  console.error("没有匹配的用例：" + only);
  process.exit(2);
}

const EMPTY_OK = [/^No diagnostics/i, /^No signatures/i, /^No code actions/i, /^No document links/i, /^No results/i, /^No hits/i, /^No conflicts/i];

const results = [];
for (const [name, args] of picked) {
  const started = Date.now();
  const proc = spawnSync(
    process.execPath,
    [cli, "call", name, "--json", JSON.stringify(args), "--workspace", workspace],
    { encoding: "utf8", timeout, env: { ...process.env, VSAB_SPAWN: "existing" } },
  );
  const ms = Date.now() - started;
  const out = (proc.stdout || "").trim();
  const err = (proc.stderr || "").trim();
  let shape = "";
  let ok = proc.status === 0 && out.length > 0 && !/^Error:/.test(out) && !/^Error:/.test(err);
  if (ok) {
    try {
      const parsed = JSON.parse(out);
      // 打印一行摘要，方便肉眼扫出「返回空但没报错」的假阳性
      if (Array.isArray(parsed)) shape = parsed.length + " 项";
      else if (parsed && typeof parsed === "object") {
        const keys = Object.keys(parsed);
        const countish = ["total", "count", "files", "hits", "nodes", "entries", "calls", "signatures", "links", "tools"];
        const found = countish.find((k) => typeof parsed[k] === "number" || Array.isArray(parsed[k]));
        if (!found) shape = keys.join(",");
        else {
          const value = Array.isArray(parsed[found]) ? parsed[found].length : parsed[found];
          // 0 不等于「坏了」，但它常常是「位置参数漂移了」——显式标出来，免得看起来像通过
          shape = found + "=" + value + (value === 0 ? "（空：位置参数可能已漂移）" : "");
        }
      }
    } catch {
      // 「No diagnostics」这类空结果文案不是 JSON，但它是合法的空答案
      if (EMPTY_OK.some((re) => re.test(out))) {
        shape = "(空结果)";
      } else {
        ok = false;
        shape = "非 JSON 输出";
      }
    }
  }
  results.push({ name, args, ok, ms, shape, out: ok ? "" : out.slice(0, 300) || err.slice(0, 300) });
  console.log((ok ? "PASS " : "FAIL ") + name.padEnd(28) + (ms + "ms").padStart(8) + "  " + shape);
}

const failed = results.filter((r) => !r.ok);
console.log("");
console.log(results.length - failed.length + "/" + results.length + " 通过");
if (failed.length) {
  console.log("");
  for (const r of failed) {
    console.log("FAIL " + r.name + " " + JSON.stringify(r.args));
    console.log("  " + r.out.replace(/\n/g, "\n  "));
  }
  process.exit(1);
}
console.log("E2E CHECKS PASSED");
