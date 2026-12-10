#!/usr/bin/env node
/**
 * 写类工具的端到端沙箱回归。
 *
 * 只读的 26 项由 scripts/e2e-check.mjs 覆盖；写类工具（create_file /
 * apply_edit / copy_file / rename_file / insert_*_symbol / replace_symbol_body /
 * git_stage / revert_file）一直是手工验证，因为它们会弹审批、且会动用户的仓库。
 * 这里在 work/tmp/e2e-write-sandbox 建一个一次性 git 仓库，用
 * `call --approval-mode never`（请求级审批覆盖，不动用户设置）走完整链路：
 * CLI → 命名管道 → 扩展 → 磁盘，每步断言磁盘内容与返回结构，结束删沙箱。
 *
 *   node scripts/e2e-write-check.mjs          # 跑完清理
 *   node scripts/e2e-write-check.mjs --keep   # 保留沙箱供人工查看
 *
 * 前置：VS Code 开着本工作区（或 --spawn 允许自动拉起），扩展 ≥0.5.1。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const HERE = resolve(import.meta.dirname ?? ".");
const REPO = resolve(HERE, "..");
const CLI = join(REPO, "dist", "cli.js");
const WORKSPACE = resolve(REPO, "..", "..");
const BASE = join(WORKSPACE, "work", "tmp", "e2e-write-sandbox");
const KEEP = process.argv.includes("--keep");
/** 每次运行一个沙箱；被 VS Code 监视器占住（EPERM）时换名字，而不是拒绝运行。 */
let SANDBOX = BASE;

/** 工具参数里的相对路径（从工作区起算；绝对路径含盘符会被 workspaceOnly 挡）。 */
const rel = (p) => relative(WORKSPACE, join(SANDBOX, p)).replaceAll("\\", "/");

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, detail = "") {
  pass += 1;
  console.log(`  [PASS] ${name}${detail ? "  " + detail : ""}`);
}

function bad(name, why) {
  fail += 1;
  failures.push(name + ": " + why);
  console.log(`  [FAIL] ${name}  ${why}`);
}

/** 一次工具调用：返回 stdout 文本；抛错时把 stderr 一起带出来。 */
function call(tool, args) {
  try {
    return execFileSync(
      process.execPath,
      [CLI, "call", tool, "--json", JSON.stringify(args), "--workspace", WORKSPACE, "--approval-mode", "never"],
      { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    const stderr = String(err.stderr ?? "").trim();
    const stdout = String(err.stdout ?? "").trim();
    throw new Error(`call ${tool} 失败: ${stderr || stdout || err.message}`);
  }
}

const read = (p) => readFileSync(join(SANDBOX, p), "utf8").replace(/\r\n/g, "\n");
const git = (...args) => execFileSync("git", ["-C", SANDBOX, ...args], { encoding: "utf8" }).trim();

/**
 * 必须失败的调用：负向用例。execFileSync 在工具返回 isError 时会抛，所以这里
 * 把异常当成功，只断言错误消息里有关键词 —— 否则"应当报错"会被记成 FAIL。
 */
function callExpectError(tool, args) {
  const argv = [CLI, "call", tool, "--json", JSON.stringify(args), "--workspace", WORKSPACE, "--approval-mode", "never"];
  try {
    const out = execFileSync(process.execPath, argv, { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
    throw new Error("EXPECTED_ERROR_BUT_OK: " + out.slice(0, 120));
  } catch (err) {
    if (String(err.message).startsWith("EXPECTED_ERROR_BUT_OK")) throw err;
    return [String(err.stderr ?? ""), String(err.stdout ?? ""), String(err.message ?? "")].join(" ");
  }
}

function step(name, fn) {
  try {
    const detail = fn();
    ok(name, detail || "");
  } catch (err) {
    bad(name, err.message);
  }
}

function setup() {
  try {
    rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    // Windows 上 VS Code 的文件监视器会持有目录句柄（EPERM）。换一个名字继续，
    // 让回收失败不影响这次回归；旧目录留着，人工删或下次重启后再删。
    SANDBOX = BASE + "-" + Date.now();
    console.log("旧沙箱被编辑器占用，改用:", SANDBOX);
  }
  mkdirSync(join(SANDBOX, "src"), { recursive: true });
  writeFileSync(
    join(SANDBOX, "src", "a.ts"),
    [
      "export function fnA(): number {",
      "  return 1;",
      "}",
      "",
      'export function fnB(): string {',
      '  return "b";',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(join(SANDBOX, "notes.txt"), "hello\n");
  // 让 TS 语言服务把沙箱当项目，workspace_symbols 才有索引可用。
  writeFileSync(
    join(SANDBOX, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true }, include: ["src/**/*.ts"] }, null, 2) + "\n",
  );
  git("init", "-q");
  git("config", "user.email", "e2e@example.com");
  git("config", "user.name", "e2e");
  git("add", "-A");
  git("commit", "-qm", "init");
}

function cleanup() {
  if (KEEP) return;
  try {
    rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
    console.log("沙箱已清理: " + SANDBOX);
  } catch (err) {
    console.log("沙箱未能删除（编辑器持有句柄，" + (err.code ?? "?") + "），手动清理: " + SANDBOX);
  }
}

function main() {
  if (!existsSync(CLI)) {
    console.error(`找不到 CLI: ${CLI}（先 npm run build）`);
    process.exit(2);
  }
  console.log("setup:", SANDBOX);
  setup();
  console.log("sandbox ready\n");

  // 1. create_file 覆盖写
  step("create_file(overwrite)", () => {
    call("create_file", { file: rel("c1.txt"), content: "created-1\n", overwrite: true });
    const text = read("c1.txt");
    if (text !== "created-1\n") throw new Error(`内容不符: ${JSON.stringify(text)}`);
    return "c1.txt = created-1";
  });

  // 2. create_file 拒绝覆盖（负向断言：必须报"已存在"）
  step("create_file(refuse overwrite)", () => {
    const out = callExpectError("create_file", { file: rel("c1.txt"), content: "x", overwrite: false });
    if (!/已存在|exist/i.test(out)) throw new Error(`应当拒绝覆盖，实际: ${out.slice(0, 160)}`);
    if (read("c1.txt") !== "created-1\n") throw new Error("被覆盖了，overwrite:false 没生效");
    return "拒绝且内容未变";
  });

  // 3. apply_edit 精确替换
  step("apply_edit", () => {
    call("apply_edit", { edits: [{ file: rel("notes.txt"), oldText: "hello", newText: "hello edited" }] });
    const text = read("notes.txt");
    if (!text.includes("hello edited")) throw new Error(`替换未生效: ${JSON.stringify(text)}`);
    return "notes.txt = hello edited";
  });

  // 4. apply_edit 未命中即整体失败（不写半截）
  step("apply_edit(oldText missing)", () => {
    const before = read("notes.txt");
    const out = callExpectError("apply_edit", { edits: [{ file: rel("notes.txt"), oldText: "NO_SUCH_TEXT", newText: "x" }] });
    if (!/未找到|not found|missing/i.test(out)) throw new Error(`应当报告未命中: ${out.slice(0, 160)}`);
    if (read("notes.txt") !== before) throw new Error("文件被改动了");
    return "未命中且未落盘";
  });

  // 5. copy_file
  step("copy_file", () => {
    call("copy_file", { file: rel("notes.txt"), to: rel("notes-copy.txt") });
    if (!existsSync(join(SANDBOX, "notes-copy.txt"))) throw new Error("副本不存在");
    if (read("notes-copy.txt") !== read("notes.txt")) throw new Error("副本内容不一致");
    return "notes-copy.txt";
  });

  // 6. rename_file
  step("rename_file", () => {
    call("rename_file", { file: rel("notes-copy.txt"), to: rel("notes-renamed.txt") });
    if (existsSync(join(SANDBOX, "notes-copy.txt"))) throw new Error("旧文件仍在");
    if (!existsSync(join(SANDBOX, "notes-renamed.txt"))) throw new Error("新文件不存在");
    return "notes-copy -> notes-renamed";
  });

  // 7. insert_before_symbol
  step("insert_before_symbol", () => {
    call("insert_before_symbol", { file: rel("src/a.ts"), symbol: "fnA", text: "// before fnA\n" });
    const text = read("src/a.ts");
    if (!text.startsWith("// before fnA\n")) throw new Error(`插入位置不对: ${JSON.stringify(text.slice(0, 40))}`);
    return "首行注释";
  });

  // 8. insert_after_symbol
  step("insert_after_symbol", () => {
    call("insert_after_symbol", { file: rel("src/a.ts"), symbol: "fnB", text: "\n// after fnB\n" });
    const text = read("src/a.ts");
    if (!/fnB[\s\S]*?\/\/ after fnB/.test(text)) throw new Error("fnB 之后没有插入");
    return "fnB 之后";
  });

  // 9. replace_symbol_body
  step("replace_symbol_body", () => {
    call("replace_symbol_body", {
      file: rel("src/a.ts"),
      symbol: "fnA",
      body: "export function fnA(): number {\n  return 42;\n}",
    });
    const text = read("src/a.ts");
    if (!text.includes("return 42;")) throw new Error("新函数体未写入");
    if (text.includes("return 1;")) throw new Error("旧函数体残留");
    return "fnA -> return 42";
  });

  // 10. rename_symbol（按符号名走 LSP，验证 startLine 1 起/0 起混用已修）
  step("rename_symbol", () => {
    const res = call("rename_symbol", { file: rel("src/a.ts"), symbol: "fnA", newName: "fnRenamed" });
    const text = read("src/a.ts");
    if (!text.includes("fnRenamed")) throw new Error(`未重命名: ${JSON.stringify(text.slice(0, 140))}`);
    if (/function fnA\b/.test(text)) throw new Error("声明没改名（可能只换了引用）");
    return "fnA -> fnRenamed  " + JSON.stringify(res).slice(0, 90);
  });

  // 11. workspace_symbols（冷窗口自愈：首次为空会自己打开 src 文件并重试）
  step("workspace_symbols", () => {
    const out = call("workspace_symbols", { query: "fnRenamed", limit: 10 });
    const text = JSON.stringify(out);
    if (!text.includes("fnRenamed")) throw new Error(`没找到符号: ${text.slice(0, 200)}`);
    if (!text.includes("src/a.ts")) throw new Error(`路径不对: ${text.slice(0, 200)}`);
    return "找到 fnRenamed @ src/a.ts";
  });

  // 12. git_stage
  step("git_stage", () => {
    call("git_stage", { repo: "work/tmp/e2e-write-sandbox", paths: ["src/a.ts"] });
    const staged = git("diff", "--cached", "--name-only");
    if (!staged.includes("src/a.ts")) throw new Error(`未暂存: ${JSON.stringify(staged)}`);
    return "src/a.ts staged";
  });

  // 13. git_stage(unstage)
  step("git_stage(unstage)", () => {
    call("git_stage", { repo: "work/tmp/e2e-write-sandbox", paths: ["src/a.ts"], unstage: true });
    const staged = git("diff", "--cached", "--name-only");
    if (staged.includes("src/a.ts")) throw new Error(`仍在暂存区: ${JSON.stringify(staged)}`);
    return "src/a.ts unstaged";
  });

  // 14. get_changed_files（沙箱仓库里必须有改动）
  step("get_changed_files", () => {
    const out = call("get_changed_files", { repo: "work/tmp/e2e-write-sandbox" });
    if (!/e2e-write-sandbox/.test(out)) throw new Error(`没有找到沙箱仓库: ${out.slice(0, 160)}`);
    if (!/modified|untracked|null/.test(out)) throw new Error(`没有改动明细: ${out.slice(0, 160)}`);
    return out.replace(/\s+/g, " ").slice(0, 70);
  });

  // 13. revert_file：盘上被外部改动后，编辑器缓冲应重读
  step("revert_file", () => {
    writeFileSync(join(SANDBOX, "notes.txt"), "disk-version\n");
    const out = call("revert_file", { file: rel("notes.txt") });
    if (/error|失败|Error/i.test(out)) throw new Error(`revert 报错: ${out.slice(0, 120)}`);
    if (read("notes.txt") !== "disk-version\n") throw new Error("盘上内容被 revert 改回去了");
    return "重读磁盘";
  });

  console.log("");
  console.log(`总计: ${pass} passed, ${fail} failed`);
  if (fail) {
    console.log("失败明细:");
    for (const line of failures) console.log("  - " + line);
    cleanup();
    process.exit(1);
  }
  cleanup();
  if (KEEP) console.log("沙箱保留: " + SANDBOX);
}

main();
