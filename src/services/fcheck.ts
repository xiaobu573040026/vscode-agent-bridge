import { exec, execFile } from "node:child_process";
import {
  collectDiagnostics,
  type DiagnosticItem,
  type DiagnosticsResult,
  type SeverityName,
} from "./diagnostics";
import type { TerminalService } from "./terminal";
import { appendFileSync, statSync } from "node:fs";
import path from "node:path";

/** Debug trace: set VSAB_TRACE=1 to record each stage into this file. Off by default —
 *  a shipped extension must not keep writing files into the workspace. */
const TRACE_FILE = process.env.VSAB_TRACE
  ? "C:\\Users\\SGY666\\Desktop\\Note11Tpro\\work\\tmp\\fcheck-trace.log"
  : "";
function trace(stage: string, extra?: unknown): void {
  if (!TRACE_FILE) return;
  const line = new Date().toISOString() + " " + stage + (extra === undefined ? "" : " " + JSON.stringify(extra)) + "\n";
  try {
    appendFileSync(TRACE_FILE, line, "utf8");
  } catch {
    // Instrumentation must never break the tool it instruments.
  }
}

/** mtime in ms, or null when the file does not exist. Used to skip the extra wait
 *  when the command provably touched nothing we are watching. */
function mtimeOf(absPath: string): number | null {
  try {
    return statSync(absPath).mtimeMs;
  } catch {
    return null;
  }
}

export interface RunAndCheckOptions {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  name?: string;
  show?: boolean;
  /** `host` (default) runs a child process: reliable exit code, no terminal queue.
   *  `terminal` runs it in the integrated terminal so a human can watch, at the cost
   *  of depending on shell integration for the exit code. */
  surface?: "host" | "terminal";
  /** Workspace root used when `cwd` is omitted. The extension host's own process cwd
   *  is the VS Code install directory, so a relative path would resolve there. */
  defaultCwd?: string;
  /** Reveals the given workspace-relative files in the editor before sampling, because
   *  the language service reports nothing for a file no editor and no tsconfig owns. */
  ensureOpen?: (files: string[]) => Promise<number>;
  files?: string[];
  changedOnly?: boolean;
  settleMs?: number;
  maxResults?: number;
  severities?: SeverityName[];
}

export interface RunAndCheckResult {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  executedIn: string;
  output: string;
  scope: {
    files?: string[];
    changedOnly: boolean;
    settledMs: number;
    opened: number;
    severities: SeverityName[];
  };
  before: { total: number };
  introduced: DiagnosticItem[];
  fixed: DiagnosticItem[];
  remaining: { total: number; truncated: boolean; note?: string };
  note?: string;
}

interface HostRun {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  cancelled: boolean;
  error?: string;
}

/** How long the language service gets to publish diagnostics after the command exits. */
const DEFAULT_SETTLE_MS = 2500;
const MAX_SETTLE_MS = 8000;

/** Extra wait after a command that left the snapshot unchanged. VS Code reloads an
 *  externally written file from disk only after its file watcher fires, then the TS
 *  service recomputes; measured 3s was sometimes too short, 8s always enough. */
const AUTO_SETTLE_MS = 5000;
const AUTO_POLL_MS = 400;
/** Snapshots need the full picture: diffing a clipped list reports fixed issues that are merely below the cap. */
const SNAPSHOT_CAP = 2000;
/** Output cap, so the diagnostics section this tool exists for is not cut away by the registry budget. */
const OUTPUT_CAP = 12000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_BUFFER = 16 * 1024 * 1024;

function keyOf(item: DiagnosticItem): string {
  return [item.file, item.line, item.column, item.severity, item.code ?? "", item.message].join("|");
}

function killTree(child: { pid?: number; kill(signal?: NodeJS.Signals | number): boolean }): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => undefined);
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/**
 * Child-process execution, used as the default surface.
 *
 * The integrated terminal reports an exit code only when shell integration captured
 * the command; whenever it does not, TerminalService waits the full timeout and then
 * serialises every later command on the same terminal behind it. Measured here: an
 * `echo` with no exit code held a 120s timeout and made the following calls fail.
 * A child process always reports an exit code, so "did the command pass" stays
 * answerable while the terminal stays available for cases where a human should watch.
 */
function hostRun(command: string, cwd: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<HostRun> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let output = "";
    const child = exec(command, { cwd, maxBuffer: MAX_BUFFER, windowsHide: true, encoding: "utf8" });
    const finish = (result: HostRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => {
      cancelled = true;
      killTree(child);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("close", (code) => finish({ exitCode: code, output, timedOut, cancelled }));
    child.on("error", (error) => finish({ exitCode: null, output, timedOut, cancelled, error: String(error) }));
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function snapshot(opts: Parameters<typeof collectDiagnostics>[0]): Promise<DiagnosticsResult> {
  try {
    return await collectDiagnostics(opts);
  } catch (error) {
    // `changedOnly` throws outside a git repository; a whole-folder listing still
    // answers "did I break anything", so degrade instead of failing the run.
    const message = error instanceof Error ? error.message : String(error);
    if (!opts.filePaths && opts.changedOnly) {
      const fallback = await collectDiagnostics({ ...opts, changedOnly: false });
      return { ...fallback, note: `${message} — 已退回全工作区诊断。` };
    }
    throw error;
  }
}

/**
 * Run a command and report what it did to the diagnostics of the touched files.
 *
 * The point is the diff, not the list: an agent that has just edited files needs to
 * know which errors it introduced and which its edit cleared, before it can decide
 * whether the rest of the list is worth reading.
 */
export async function runAndCheck(
  terminal: TerminalService | undefined,
  opts: RunAndCheckOptions,
  signal?: AbortSignal,
): Promise<RunAndCheckResult> {
  const files = opts.files && opts.files.length ? opts.files : undefined;
  const changedOnly = files ? false : (opts.changedOnly ?? true);
  const severities: SeverityName[] =
    opts.severities && opts.severities.length ? opts.severities : ["error", "warning"];
  const maxResults = Math.max(1, Math.min(500, opts.maxResults ?? 80));
  const base = { filePaths: files, severities, changedOnly, maxResults: SNAPSHOT_CAP };
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, opts.timeoutMs ?? 120_000));
  const surface = opts.surface ?? "host";
  const runCwd = opts.cwd ?? opts.defaultCwd;

  trace('enter', { surface, files, changedOnly, timeoutMs });
  let openedFiles = 0;
  if (files && opts.ensureOpen) {
    try {
      openedFiles = await opts.ensureOpen(files);
      // A file that was just revealed still waits for the language service to schedule it.
      await new Promise((resolve) => setTimeout(resolve, 800));
      trace('opened');
    } catch {
      // Best effort: a file that cannot be opened simply contributes no diagnostics.
    }
  }
  const before = await snapshot(base);
  const watched = files
    ? files.map((rel) => (opts.defaultCwd ? path.resolve(opts.defaultCwd, rel) : rel))
    : undefined;
  const mtimesBefore = watched?.map((abs) => mtimeOf(abs));
  trace('before-done', { total: before.items.length, watched: watched?.length ?? 0 });
  const startedAt = Date.now();
  let exitCode: number | null = null;
  let timedOut = false;
  let cancelled = false;
  let executedIn: string = surface;
  let output = "";
  let runError: string | undefined;

  if (surface === "terminal") {
    if (!terminal) throw new Error("terminal surface requested but the terminal service is unavailable");
    const run = await terminal.execute({
      command: opts.command,
      cwd: runCwd,
      timeoutMs,
      name: opts.name,
      show: opts.show,
      signal,
    });
    exitCode = run.exitCode ?? null;
    timedOut = run.timedOut;
    output = run.output;
    executedIn = run.executedIn ?? "terminal";
    runError = run.error;
  } else {
    const run = await hostRun(opts.command, runCwd, timeoutMs, signal);
    exitCode = run.exitCode;
    timedOut = run.timedOut;
    cancelled = run.cancelled;
    output = run.output;
    runError = run.error;
  }
  const durationMs = Date.now() - startedAt;
  trace('command-done', { exitCode, timedOut, cancelled, durationMs, executedIn, runError });

  const requestedSettleMs = Math.max(0, Math.min(MAX_SETTLE_MS, opts.settleMs ?? DEFAULT_SETTLE_MS));
  if (requestedSettleMs) await new Promise((resolve) => setTimeout(resolve, requestedSettleMs));
  trace('settled', { requestedSettleMs });

  let after = await snapshot({ ...base, maxResults: SNAPSHOT_CAP });
  let settledMs = requestedSettleMs;
  if (requestedSettleMs > 0) {
    const keysOf = (set: Set<string>, other: Set<string>): boolean =>
      set.size === other.size && [...set].every((key) => other.has(key));
    const beforeKeysProbe = new Set(before.items.map(keyOf));
    let unchanged = keysOf(new Set(after.items.map(keyOf)), beforeKeysProbe);
    // A command that rewrites a file already open in the editor does not show up
    // until VS Code reloads it from disk, so a still-equal snapshot may just be young.
    // Only chase when a watched file actually changed: a command that touched
    // nothing would otherwise idle the full extra budget for no reason.
    const touched =
      !watched || !mtimesBefore
        ? true
        : watched.some((abs, index) => mtimeOf(abs) !== mtimesBefore[index]);
    const deadline = Date.now() + AUTO_SETTLE_MS;
    while (touched && unchanged && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, AUTO_POLL_MS));
      settledMs += AUTO_POLL_MS;
      after = await snapshot({ ...base, maxResults: SNAPSHOT_CAP });
      unchanged = keysOf(new Set(after.items.map(keyOf)), beforeKeysProbe);
    }
    trace('auto-settle', { settledMs, unchanged });
  }
  trace('after-done', { total: after.items.length, note: after.note });
  const beforeKeys = new Set(before.items.map(keyOf));
  const afterKeys = new Set(after.items.map(keyOf));
  const introduced = after.items.filter((item) => !beforeKeys.has(keyOf(item)));
  const fixed = before.items.filter((item) => !afterKeys.has(keyOf(item)));

  const capped =
    output.length > OUTPUT_CAP
      ? `${output.slice(0, OUTPUT_CAP)}\n…[output truncated, ${output.length - OUTPUT_CAP} chars dropped]`
      : output;

  const notes: string[] = [];
  if (surface === "terminal") notes.push("终端模式下退出码依赖 shell integration，拿不到时会等到超时。");
  if (changedOnly) notes.push("检查范围是 git 变更文件（不是全工作区）；命令新建的文件也会被覆盖。");
  if (runError) notes.push(`命令本身报错：${runError}`);
  if (timedOut) notes.push(`命令超时（${timeoutMs}ms）已被终止。`);
  if (cancelled) notes.push("请求被取消，子进程已终止。");
  if (!introduced.length && !timedOut && !cancelled && exitCode === 0) {
    notes.push(
      settledMs > requestedSettleMs
        ? "命令成功且没有新增诊断（已自动多等到 " + settledMs + "ms）。"
        : "命令成功且没有新增诊断。",
    );
  }
  if (exitCode !== 0 && !timedOut && !cancelled) notes.push("命令退出码非 0，诊断只反映当前状态，不代表改对了。");

  return {
    command: opts.command,
    exitCode,
    timedOut,
    cancelled,
    durationMs,
    executedIn,
    output: capped,
    scope: { files, changedOnly, settledMs, opened: openedFiles, severities },
    before: { total: before.items.length },
    introduced: introduced.slice(0, maxResults),
    fixed: fixed.slice(0, maxResults),
    remaining: {
      total: after.items.length,
      truncated: after.items.length > maxResults,
      note: after.note ?? before.note,
    },
    note: notes.join(" "),
  };
}
