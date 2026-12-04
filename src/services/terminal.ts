import { exec } from "child_process";
import * as vscode from "vscode";
import { activeFolder } from "./workspace";

interface Capture {
  name: string;
  chunks: string[];
  size: number;
  startedAt: number;
  exitCode?: number;
  running: boolean;
}

const MAX_CAPTURE = 200_000;

export function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");
}

export class TerminalService {
  private terminals = new Map<string, vscode.Terminal>();
  private captures = new Map<string, Capture>();
  private counter = 0;

  private ensure(name?: string, cwd?: string): { terminal: vscode.Terminal; capture: Capture } {
    const label = name || "agent-bridge-" + ++this.counter;
    let terminal = this.terminals.get(label);
    if (!terminal || terminal.exitStatus !== undefined) {
      terminal = vscode.window.createTerminal({
        name: label,
        cwd: cwd || activeFolder()?.uri.fsPath,
        isTransient: false,
      });
      this.terminals.set(label, terminal);
    }
    let capture = this.captures.get(label);
    if (!capture) {
      capture = { name: label, chunks: [], size: 0, startedAt: Date.now(), running: false };
      this.captures.set(label, capture);
    }
    return { terminal, capture };
  }

  private append(capture: Capture, text: string): void {
    const clean = stripAnsi(text);
    capture.chunks.push(clean);
    capture.size += clean.length;
    while (capture.size > MAX_CAPTURE && capture.chunks.length > 1) {
      const dropped = capture.chunks.shift() as string;
      capture.size -= dropped.length;
    }
  }

  private runInHost(
    command: string,
    cwd: string | undefined,
    timeoutMs: number,
  ): Promise<{ exitCode: number | null; output: string; timedOut: boolean }> {
    return new Promise((resolve) => {
      exec(
        command,
        { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
        (err, stdout, stderr) => {
          const out = (stdout ?? "") + (stderr ? (stdout ? "\n[stderr]\n" : "") + stderr : "");
          const code = (err as { code?: number | string } | null)?.code;
          resolve({
            exitCode: err ? (typeof code === "number" ? code : 1) : 0,
            output: out,
            timedOut: Boolean(err && (err as { killed?: boolean }).killed),
          });
        },
      );
    });
  }

  async execute(opts: {
    command: string;
    name?: string;
    cwd?: string;
    timeoutMs?: number;
    show?: boolean;
  }): Promise<{
    terminal: string;
    exitCode?: number;
    output: string;
    timedOut: boolean;
    executedIn?: "terminal" | "host";
    note?: string;
  }> {
    const { terminal, capture } = this.ensure(opts.name, opts.cwd);
    if (opts.show !== false) terminal.show(false);
    capture.running = true;
    capture.exitCode = undefined;

    const integration = (terminal as unknown as {
      shellIntegration?: {
        executeCommand(cmd: string): {
          read(): AsyncIterable<string>;
          exitCode: Thenable<number | undefined>;
        };
      };
    }).shellIntegration;

    const timeoutMs = Math.max(1000, Math.min(600000, opts.timeoutMs ?? 120000));

    if (!integration) {
      // No shell integration means the terminal cannot report output or an exit code. An agent needs both,
      // so run the command as a real child process in the extension host instead of firing and forgetting.
      const host = await this.runInHost(opts.command, opts.cwd || activeFolder()?.uri.fsPath, timeoutMs);
      this.append(capture, host.output);
      capture.running = false;
      capture.exitCode = host.exitCode ?? undefined;
      return {
        terminal: capture.name,
        exitCode: host.exitCode ?? undefined,
        output: host.output.slice(-20000),
        timedOut: host.timedOut,
        executedIn: "host",
        note:
          "shell integration is unavailable for this terminal, so the command ran as a child process of the extension host " +
          "(same workspace cwd and environment, but no terminal UI). Enable terminal.integrated.shellIntegration to run it visibly.",
      };
    }

    const execution = integration.executeCommand(opts.command);
    const reader = (async () => {
      for await (const chunk of execution.read()) this.append(capture, chunk);
    })();

    let timedOut = false;
    const timer = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), timeoutMs));
    const done = Promise.race([execution.exitCode.then((code) => code), timer]);
    const outcome = await done;
    if (outcome === "timeout") {
      timedOut = true;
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
    };
  }

  output(name?: string, maxChars = 8000): { terminal: string; running: boolean; exitCode?: number; output: string } {
    const target = name ? this.captures.get(name) : [...this.captures.values()].sort((a, b) => b.startedAt - a.startedAt)[0];
    if (!target) return { terminal: name ?? "", running: false, output: "" };
    const text = target.chunks.join("");
    return {
      terminal: target.name,
      running: target.running,
      exitCode: target.exitCode,
      output: text.slice(-Math.max(500, Math.min(200000, maxChars))),
    };
  }

  list(): Array<{ name: string; running: boolean; exitCode?: number; chars: number }> {
    return [...this.captures.values()].map((c) => ({ name: c.name, running: c.running, exitCode: c.exitCode, chars: c.size }));
  }

  dispose(): void {
    for (const terminal of this.terminals.values()) terminal.dispose();
    this.terminals.clear();
    this.captures.clear();
  }
}
