import { spawn } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";

/** How eager the CLI is about starting VS Code. */
export type SpawnMode = "never" | "on-demand" | "always";

export interface EnsureOptions {
  spawnMode: SpawnMode;
  /** How long to wait for the extension to open its channel after launching. */
  timeoutMs?: number;
  pollMs?: number;
  /**
   * --reuse-window replaces whatever the user currently has in that window, so it
   * is opt-in. The default opens a new window and leaves their workspace intact.
   */
  reuseWindow?: boolean;
  /** How long to wait before asking the editor to open again (default 30s). */
  retryEveryMs?: number;
  /** Total open requests for one ensure() call (default 2: initial + 1 retry). */
  maxLaunches?: number;
  log?: (msg: string) => void;
}

export type EnsureOutcome =
  | { state: "already-running" }
  | { state: "spawned"; command: string }
  | { state: "unreachable"; reason: string };

/**
 * A cold start has to launch Electron, restore the window and activate the
 * extension. Measured on this Windows install (work\tmp\coldstart-experiment.cjs,
 * 4 samples from a fully stopped state): 25s, 26s, 31s, 70-110s. The slow sample
 * happened while another VS Code instance was still alive, so the tail is the
 * single-instance hand-off, not Electron itself. 90s is ~3x the clean path and
 * still reports a real failure in half the time the earlier 180s did.
 */
const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_POLL_MS = 400;
/**
 * A half-dead Code.exe left behind by a force-kill keeps the single-instance
 * lock and silently swallows `--new-window` (measured: 90s with 4 stray
 * processes, channel never came up). Asking again once costs nothing when the
 * editor is healthy and recovers the case where the first request was lost.
 */
const DEFAULT_RETRY_MS = 30_000;
const DEFAULT_MAX_LAUNCHES = 2;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when something answers on the channel. A short timeout keeps polling cheap. */
export function probeChannel(channel: string, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(channel);
    let settled = false;
    const settle = (alive: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(timeoutMs, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
}

/**
 * Launchers in priority order. VSAB_CODE_PATH wins so a portable/portable-mode
 * install (or Insiders) can be pointed at explicitly.
 */
export function codeCandidates(): string[] {
  const out: string[] = [];
  const push = (candidate?: string) => {
    if (candidate && !out.includes(candidate)) out.push(candidate);
  };
  push(process.env.VSAB_CODE_PATH);
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    if (local) {
      push(path.join(local, "Programs", "Microsoft VS Code", "Code.exe"));
      push(path.join(local, "Programs", "Microsoft VS Code Insiders", "Code.exe"));
    }
    push(path.join(programFiles, "Microsoft VS Code", "Code.exe"));
    push(path.join(programFilesX86, "Microsoft VS Code", "Code.exe"));
    for (const dir of (process.env.PATH ?? "").split(";")) {
      if (!dir) continue;
      push(path.join(dir, "Code.exe"));
      push(path.join(dir, "code.cmd"));
    }
  } else if (process.platform === "darwin") {
    push("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code");
    push("/usr/local/bin/code");
    push(path.join(process.env.HOME ?? "", ".local", "bin", "code"));
  } else {
    for (const dir of (process.env.PATH ?? "").split(":")) {
      if (!dir) continue;
      push(path.join(dir, "code"));
    }
    push("/snap/bin/code");
    push("/usr/share/code/bin/code");
  }
  return out;
}

function exists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export function findCode(): string | undefined {
  return codeCandidates().find(exists);
}

/** Installed bridge extension folders, newest-looking first (diagnostics only). */
export function findExtensionFolders(): string[] {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const roots = [path.join(home, ".vscode", "extensions"), path.join(home, ".vscode-insiders", "extensions")];
  const found: string[] = [];
  for (const root of roots) {
    if (!exists(root)) continue;
    try {
      for (const name of fs.readdirSync(root)) {
        if (/^vsab\.vscode-agent-bridge-/i.test(name) || /vscode-agent-bridge/i.test(name)) found.push(path.join(root, name));
      }
    } catch {
      /* unreadable directory: nothing to report */
    }
  }
  return found;
}

function diagnose(workspace: string, channel: string, waitedMs: number): string {
  const lines = [
    "等了 " + Math.round(waitedMs / 1000) + " 秒，通道 " + channel + " 仍然无响应。",
    "工作区：" + workspace,
  ];
  const launcher = findCode();
  lines.push("启动器：" + (launcher ?? "未找到（可用环境变量 VSAB_CODE_PATH 指定 Code.exe）"));
  const exts = findExtensionFolders();
  lines.push("已装扩展：" + (exts.length ? exts.map((e) => path.basename(e)).join(", ") : "未找到 vsab.vscode-agent-bridge（请先安装 vsix）"));
  lines.push("常见原因：VS Code 弹出了「是否信任此工作区」对话框未点信任；窗口被其它实例 --reuse-window 抢走；扩展被禁用。");
  lines.push("若刚强制结束过 Code.exe：残留的半死实例会吞掉 --new-window，手动打开一次 VS Code 就会恢复。");
  return lines.join("\n");
}

/**
 * Windows install roots. The payload (resources/app/out/cli.js) lives under a
 * hashed directory on some installs — bin/code.cmd points at
 * "..\fd90a6deb0\resources\app\out\cli.js" — so the payload must be discovered
 * from code.cmd instead of assuming the plain layout.
 */
function windowsInstallRoots(): string[] {
  const roots: string[] = [];
  const local = process.env.LOCALAPPDATA;
  const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  if (local) {
    roots.push(path.join(local, "Programs", "Microsoft VS Code"));
    roots.push(path.join(local, "Programs", "Microsoft VS Code Insiders"));
  }
  roots.push(path.join(programFiles, "Microsoft VS Code"));
  roots.push(path.join(programFilesX86, "Microsoft VS Code"));
  return roots;
}

/** Resolve the CLI payload out of a code.cmd, e.g. "%~dp0..\<payload>\...\cli.js". */
function resolveCodeCmdPayload(cmdPath: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(cmdPath, "utf8");
  } catch {
    return undefined;
  }
  const match = /"%~dp0\.\.\\([^"]*cli\.js)"/i.exec(text);
  if (!match) return undefined;
  const resolved = path.resolve(path.dirname(cmdPath), "..", match[1]);
  return exists(resolved) ? resolved : undefined;
}

interface WindowsLauncher {
  exe: string;
  cliJs: string;
  env: NodeJS.ProcessEnv;
}

/**
 * What bin/code.cmd does, without a shell: Code.exe in ELECTRON_RUN_AS_NODE mode
 * running the CLI payload. Passing `--new-window` straight to Code.exe fails
 * with "bad option" (measured: exit 9) because Electron parses it as a Chromium
 * switch, which is why the launcher must go through the CLI payload.
 */
export function windowsLauncher(): WindowsLauncher | undefined {
  const explicit = process.env.VSAB_CODE_PATH;
  if (explicit && /\.exe$/i.test(explicit) && exists(explicit)) {
    const cliJs = resolveCodeCmdPayload(path.join(path.dirname(explicit), "bin", "code.cmd"));
    if (cliJs) return { exe: explicit, cliJs, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", VSCODE_DEV: "" } };
  }
  for (const root of windowsInstallRoots()) {
    const cmdPath = path.join(root, "bin", "code.cmd");
    const exe = path.join(root, "Code.exe");
    if (!exists(cmdPath) || !exists(exe)) continue;
    const cliJs = resolveCodeCmdPayload(cmdPath);
    if (cliJs) return { exe, cliJs, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", VSCODE_DEV: "" } };
  }
  return undefined;
}

/**
 * Launch VS Code on the folder with no shell in between when we have a real
 * executable, so a path containing spaces or quotes cannot be re-parsed.
 */
export function openFolder(folder: string, reuseWindow = false): { command: string; pid?: number } {
  // Launching the editor on a path that does not exist would open a "folder not
  // found" dialog and then wait out the whole timeout. Fail here with the reason.
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(folder).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new Error("工作区目录不存在，无法启动 VS Code：" + folder + "（--workspace 必须是 VS Code 要打开的文件夹）");
  }
  const args = [reuseWindow ? "--reuse-window" : "--new-window", folder];

  if (process.platform === "win32") {
    const target = windowsLauncher();
    if (target) {
      const child = spawn(target.exe, [target.cliJs, ...args], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: target.env,
      });
      child.on("error", () => undefined);
      child.unref();
      return { command: target.exe + " " + target.cliJs + " " + args.map((a) => '"' + a + '"').join(" "), pid: child.pid };
    }
    // No resolvable payload: let cmd.exe run code.cmd, which is the documented
    // launcher and does its own quoting.
    const cmdPath = windowsInstallRoots()
      .map((root) => path.join(root, "bin", "code.cmd"))
      .find(exists);
    if (!cmdPath) {
      throw new Error(
        "找不到 VS Code：已试过 " + windowsInstallRoots().join(" | ") + "；可设置环境变量 VSAB_CODE_PATH 指向 Code.exe。",
      );
    }
    const child = spawn(cmdPath, args, { shell: true, detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => undefined);
    child.unref();
    return { command: cmdPath + " " + args.map((a) => '"' + a + '"').join(" "), pid: child.pid };
  }

  const exe = findCode();
  if (!exe) {
    throw new Error(
      "找不到 VS Code：已试过 " + codeCandidates().slice(0, 5).join(" | ") + "；可设置环境变量 VSAB_CODE_PATH 指向 code 可执行文件。",
    );
  }
  const child = spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: true });
  // A spawn failure must not crash the bridge: the wait loop reports the timeout with diagnostics.
  child.on("error", () => undefined);
  child.unref();
  return { command: exe + " " + args.map((a) => '"' + a + '"').join(" "), pid: child.pid };
}

/**
 * Make sure something answers on the channel, starting VS Code when allowed.
 * Returns "already-running" without touching the user's desktop when the channel
 * is up, which is the common case.
 */
export async function ensureBridge(workspace: string, channel: string, options: EnsureOptions): Promise<EnsureOutcome> {
  const log = options.log ?? (() => undefined);
  if (await probeChannel(channel)) return { state: "already-running" };
  if (options.spawnMode === "never") {
    return {
      state: "unreachable",
      reason: diagnose(workspace, channel, 0) + "\n（--spawn never：按配置不自动启动 VS Code）",
    };
  }
  let launched: { command: string; pid?: number };
  try {
    launched = openFolder(workspace, options.reuseWindow === true);
  } catch (err) {
    return { state: "unreachable", reason: (err as Error).message };
  }
  log("[vsab] 正在为你启动 VS Code：" + launched.command);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const retryEveryMs = options.retryEveryMs ?? DEFAULT_RETRY_MS;
  const maxLaunches = Math.max(1, options.maxLaunches ?? DEFAULT_MAX_LAUNCHES);
  const startedAt = Date.now();
  let launches = 1;
  while (Date.now() - startedAt < timeoutMs) {
    await sleep(pollMs);
    if (await probeChannel(channel)) {
      log("[vsab] 通道已就绪（" + Math.round((Date.now() - startedAt) / 100) / 10 + "s）");
      return { state: "spawned", command: launched.command };
    }
    const elapsed = Date.now() - startedAt;
    if (launches < maxLaunches && elapsed >= launches * retryEveryMs) {
      try {
        launched = openFolder(workspace, options.reuseWindow === true);
        launches += 1;
        log("[vsab] " + Math.round(elapsed / 1000) + "s 内通道仍无响应，已再发一次打开请求：" + launched.command);
      } catch (err) {
        launches = maxLaunches;
        log("[vsab] 重试打开请求失败：" + (err as Error).message);
      }
    }
  }
  const retried = launches > 1 ? "\n已发出 " + launches + " 次打开请求（可能是强制结束留下的实例吞掉了请求）。" : "";
  return { state: "unreachable", reason: diagnose(workspace, channel, Date.now() - startedAt) + retried };
}
