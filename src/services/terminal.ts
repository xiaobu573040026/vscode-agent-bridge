import { exec, execFile } from "child_process";
import type { ChildProcess } from "child_process";
import * as path from "path";
import * as vscode from "vscode";
import { activeFolder, workspaceOnly } from "./workspace";

interface Capture {
  name: string;
  chunks: string[];
  size: number;
  startedAt: number;
  exitCode?: number;
  running: boolean;
  /** Each command gets an id; output from a timed-out run must not land in the next one. */
  runId: number;
}

interface ShellIntegration {
  executeCommand(cmd: string): {
    read(): AsyncIterable<string>;
    exitCode: Thenable<number | undefined>;
  };
}

const MAX_CAPTURE = 200_000;
/** How long to wait for a fresh terminal's shell integration before falling back to the host. */
const INTEGRATION_WAIT_MS = 3000;

export function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");
}

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      // exec() spawns through cmd.exe, so the real command is a grandchild;
      // killing only the direct child would leave it running.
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

export class TerminalService {
  private terminals = new Map<string, vscode.Terminal>();
  private captures = new Map<string, Capture>();
  /** One in-flight command per terminal; parallel runs would interleave their captured output. */
  private queues = new Map<string, Promise<unknown>>();
  /** cwd each named terminal was created with, so a different cwd rebuilds it. */
  private cwds = new Map<string, string | undefined>();
  /** Child processes started on the host path, killed when the extension stops. */
  private hosts = new Set<ChildProcess>();
  private counter = 0;
  private runCounter = 0;

  private nextLabel(): string {
    return "agent-bridge-" + ++this.counter;
  }

  private ensure(label: string, cwd: string | undefined): { terminal: vscode.Terminal; capture: Capture; cwdChanged: boolean } {
    let terminal = this.terminals.get(label);
    // A terminal inherits the cwd it was created with. Reusing one across a
    // different cwd ran the command in the old directory while checkedCwd()
    // validated the requested one - the check and the execution disagreed.
    const cwdChanged = !!terminal && this.cwds.get(label) !== cwd;
    const recreated = !terminal || terminal.exitStatus !== undefined || cwdChanged;
    if (!terminal || recreated) {
      terminal?.dispose();
      terminal = vscode.window.createTerminal({ name: label, cwd, isTransient: false });
      this.terminals.set(label, terminal);
      this.cwds.set(label, cwd);
    }
    let capture = this.captures.get(label);
    if (!capture || recreated) {
      // A rebuilt terminal starts with an empty buffer; keeping the old capture
      // made get_terminal_output mix two unrelated commands.
      capture = { name: label, chunks: [], size: 0, startedAt: Date.now(), running: false, runId: 0 };
      this.captures.set(label, capture);
    }
    return { terminal, capture, cwdChanged };
  }

  private append(capture: Capture, text: string, runId = capture.runId): void {
    // A timed-out shell-integration run keeps producing output after the caller
    // returned. Dropping it keeps the next command's capture clean.
    if (runId !== capture.runId) return;
    const clean = stripAnsi(text);
    if (!clean) return;
    capture.chunks.push(clean);
    capture.size += clean.length;
    while (capture.size > MAX_CAPTURE && capture.chunks.length > 1) {
      const dropped = capture.chunks.shift() as string;
      capture.size -= dropped.length;
    }
  }

  private checkedCwd(cwd: string | undefined): string | undefined {
    const folder = activeFolder();
    const fallback = folder?.uri.fsPath;
    if (!cwd) return fallback;
    const abs = path.isAbsolute(cwd) ? path.normalize(cwd) : folder ? path.resolve(folder.uri.fsPath, cwd) : cwd;
    // cwd used to bypass the workspace boundary entirely: execute_command({cwd:"C:\\Windows"}) ran happily.
    if (workspaceOnly()) {
      if (!folder) throw new Error("workspaceOnly is on but no workspace folder is open");
      const rel = path.relative(path.resolve(folder.uri.fsPath), abs);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error("cwd escapes the workspace: " + cwd + " (root: " + folder.uri.fsPath + "). Disable vsab.security.workspaceOnly to allow this.");
      }
    }
    return abs;
  }

  private waitForIntegration(terminal: vscode.Terminal): Promise<ShellIntegration | undefined> {
    const direct = (terminal as unknown as { shellIntegration?: ShellIntegration }).shellIntegration;
    if (direct) return Promise.resolve(direct);
    // New terminals activate shell integration asynchronously; reading the
    // property immediately always returned undefined and forced the host path.
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: ShellIntegration | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sub.dispose();
        resolve(value);
      };
      const timer = setTimeout(() => finish(undefined), INTEGRATION_WAIT_MS);
      const sub = vscode.window.onDidChangeTerminalShellIntegration((e) => {
        if (e.terminal === terminal) finish(e.shellIntegration as unknown as ShellIntegration);
      });
    });
  }

  private runInHost(
    command: string,
    cwd: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number | null; output: string; timedOut: boolean; cancelled: boolean; error?: string }> {
    return new Promise((resolve) => {
      let timedOut = false;
      let cancelled = false;
      let settled = false;
      const child = exec(
        command,
        { cwd, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
        (err, stdout, stderr) => {
          this.hosts.delete(child);
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          const out = (stdout ?? "") + (stderr ? (stdout ? "\n[stderr]\n" : "") + stderr : "");
          const code = (err as { code?: number | string } | null)?.code;
          const message = err ? (err as Error).message || String(err) : undefined;
          resolve({
            exitCode: err ? (typeof code === "number" ? code : 1) : 0,
            output: out,
            timedOut: timedOut || Boolean(err && (err as { killed?: boolean }).killed),
            cancelled,
            // Keep the reason (ENOENT, EACCES, bad cwd) instead of reporting a silent exit code 1.
            error: message,
          });
        },
      );
      if (child.pid) this.hosts.add(child);
      // notifications/cancelled must actually stop the work: the response alone
      // being dropped would leave the command running.
      const onAbort = () => {
        cancelled = true;
        killTree(child);
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
    });
  }

  async execute(opts: {
    command: string;
    name?: string;
    cwd?: string;
    timeoutMs?: number;
    show?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    terminal: string;
    exitCode?: number;
    output: string;
    timedOut: boolean;
    executedIn?: "terminal" | "host";
    error?: string;
    note?: string;
  }> {
    const label = opts.name || this.nextLabel();
    const previous = this.queues.get(label) ?? Promise.resolve();
    const run = previous.then(() => this.runOnce({ ...opts, name: label }), () => this.runOnce({ ...opts, name: label }));
    this.queues.set(label, run.then(() => undefined, () => undefined));
    return run;
  }

  private async runOnce(opts: {
    command: string;
    name?: string;
    cwd?: string;
    timeoutMs?: number;
    show?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    terminal: string;
    exitCode?: number;
    output: string;
    timedOut: boolean;
    executedIn?: "terminal" | "host";
    error?: string;
    note?: string;
  }> {
    if (opts.signal?.aborted) {
      return {
        terminal: opts.name ?? this.nextLabel(),
        output: "",
        timedOut: false,
        error: "cancelled before the command started",
      };
    }
    const cwd = this.checkedCwd(opts.cwd);
    const { terminal, capture, cwdChanged } = this.ensure(opts.name ?? this.nextLabel(), cwd);
    if (opts.show !== false) terminal.show(false);
    const runId = ++this.runCounter;
    capture.runId = runId;
    capture.running = true;
    capture.exitCode = undefined;

    const timeoutMs = Math.max(1000, Math.min(600000, opts.timeoutMs ?? 120000));
    const integration = await this.waitForIntegration(terminal);

    if (!integration) {
      // No shell integration means the terminal cannot report output or an exit
      // code. An agent needs both, so run a real child process instead.
      const host = await this.runInHost(opts.command, cwd, timeoutMs, opts.signal);
      this.append(capture, host.output, runId);
      capture.running = false;
      capture.exitCode = host.exitCode ?? undefined;
      return {
        terminal: capture.name,
        exitCode: host.exitCode ?? undefined,
        output: host.output.slice(-20000),
        timedOut: host.timedOut,
        executedIn: "host",
        error: host.error,
        note:
          "shell integration is unavailable for this terminal (it did not activate within " + INTEGRATION_WAIT_MS + "ms), " +
          "so the command ran as a child process of the extension host (same workspace cwd and environment, but no terminal UI). " +
          "Enable terminal.integrated.shellIntegration to run it visibly." +
          (cwdChanged ? " The named terminal was rebuilt because cwd changed." : "") +
          (host.cancelled ? " The request was cancelled and the child process was killed." : ""),
      };
    }

    const execution = integration.executeCommand(opts.command);
    const reader = (async () => {
      for await (const chunk of execution.read()) this.append(capture, chunk, runId);
    })();

    let timedOut = false;
    const timer = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), timeoutMs));
    // vscode 的 TerminalShellExecution.exitCode 在部分构建上是 undefined：
    // 直接 .then 会抛 TypeError，把一条本来能跑的命令整成失败。没有退出码时退化为等 reader 结束。
    const exit = execution.exitCode
      ? Promise.resolve(execution.exitCode as PromiseLike<number | undefined>)
      : reader.then(() => undefined);
    const outcome = await Promise.race([exit, reader.then(() => "reader" as const), timer]);
    if (outcome === "timeout") {
      timedOut = true;
      // There is no supported API to signal a terminal command; say so instead of
      // pretending the run finished.
      this.append(capture, "\n[agent-bridge] timed out after " + timeoutMs + "ms; the command may still be running in the terminal\n", runId);
    } else if (typeof outcome === "number") {
      capture.exitCode = outcome;
    }
    await Promise.race([reader, new Promise((r) => setTimeout(r, 1500))]);
    capture.running = false;

    return {
      terminal: capture.name,
      exitCode: capture.exitCode,
      output: capture.chunks.join("").slice(-20000),
      timedOut,
      executedIn: "terminal",
      note: [
        timedOut ? "timed out; the command was not terminated because shell integration offers no signal API" : "",
        cwdChanged ? "the named terminal was rebuilt because cwd changed" : "",
      ]
        .filter(Boolean)
        .join("; ") || undefined,
    };
  }

  output(
    name?: string,
    maxChars = 8000,
    tailLines?: number,
  ): { terminal: string; running: boolean; exitCode?: number; output: string; lines: number } {
    const target = name ? this.captures.get(name) : [...this.captures.values()].sort((a, b) => b.startedAt - a.startedAt)[0];
    if (!target) return { terminal: name ?? "", running: false, output: "", lines: 0 };
    const text = target.chunks.join("");
    // A build log is far cheaper to read by its tail than to scroll; cutting by line
    // keeps a report's last summary block intact where a byte cut would split it.
    const keep = tailLines && tailLines > 0 ? text.split(/\r?\n/).slice(-Math.min(tailLines, 20000)) : undefined;
    const selected = keep ? keep.join("\n") : text;
    return {
      terminal: target.name,
      running: target.running,
      exitCode: target.exitCode,
      output: selected.slice(-Math.max(500, Math.min(200000, maxChars))),
      lines: keep ? keep.length : text.split(/\r?\n/).length,
    };
  }

  list(): Array<{ name: string; running: boolean; exitCode?: number; chars: number }> {
    return [...this.captures.values()].map((c) => ({ name: c.name, running: c.running, exitCode: c.exitCode, chars: c.size }));
  }

  dispose(): void {
    // Host commands outlive a deactivate() otherwise: they keep writing to the
    // workspace after the extension is gone.
    for (const child of this.hosts) killTree(child);
    this.hosts.clear();
    for (const terminal of this.terminals.values()) terminal.dispose();
    this.terminals.clear();
    this.cwds.clear();
    this.captures.clear();
    this.queues.clear();
  }
}
