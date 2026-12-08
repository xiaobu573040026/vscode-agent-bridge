import * as net from "net";
import { ensureBridge, probeChannel } from "./launch";
import type { EnsureOptions, EnsureOutcome } from "./launch";

interface Pending {
  resolve: (message: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * One lazy connection to the extension.
 *
 * The old CLI connected once at startup and exited when the channel was missing,
 * so a closed VS Code window made every tool disappear from the client. Here the
 * connection is established (and VS Code optionally launched) only when a tool
 * actually needs the editor, and a dropped channel is re-established on the next
 * call instead of killing the process.
 */
export class Backend {
  private socket?: net.Socket;
  private buffer = "";
  private pending = new Map<string, Pending>();
  private attaching?: Promise<void>;
  private lastCloseReason = "";

  constructor(
    private readonly channel: string,
    private readonly workspace: string,
    private readonly options: EnsureOptions,
  ) {}

  get connected(): boolean {
    return !!this.socket && !this.socket.destroyed;
  }

  get closeReason(): string {
    return this.lastCloseReason;
  }

  /** Connect only if the channel already answers; never launches VS Code. */
  async tryConnect(): Promise<boolean> {
    if (this.connected) return true;
    if (!(await probeChannel(this.channel))) return false;
    try {
      await this.attach();
      return true;
    } catch {
      return false;
    }
  }

  /** Connect, launching VS Code when the configured mode allows it. */
  async ensure(): Promise<EnsureOutcome> {
    if (this.connected) return { state: "already-running" };
    if (await probeChannel(this.channel)) {
      await this.attach();
      return { state: "already-running" };
    }
    const outcome = await ensureBridge(this.workspace, this.channel, this.options);
    if (outcome.state === "unreachable") throw new Error(outcome.reason);
    await this.attach();
    return outcome;
  }

  private attach(): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (this.attaching) return this.attaching;
    this.attaching = new Promise<void>((resolve, reject) => {
      const socket = net.createConnection(this.channel);
      socket.setEncoding("utf8");
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(err);
      };
      socket.once("error", (err) => fail(new Error("cannot reach VS Code at " + this.channel + ": " + err.message)));
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        socket.off("error", fail as unknown as () => void);
        this.socket = socket;
        socket.on("data", (chunk: string) => this.onData(chunk));
        socket.on("error", (err) => this.onGone("channel error: " + err.message));
        socket.on("close", () => this.onGone("channel closed (VS Code window closed or extension stopped)"));
        resolve();
      });
    }).finally(() => {
      this.attaching = undefined;
    });
    return this.attaching;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.dispatch(line);
      index = this.buffer.indexOf("\n");
    }
  }

  private dispatch(line: string): void {
    let message: { id?: unknown; result?: unknown; error?: { message?: string } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    const key = message.id === undefined || message.id === null ? undefined : String(message.id);
    if (key === undefined) return;
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    clearTimeout(entry.timer);
    entry.resolve(message);
  }

  private onGone(reason: string): void {
    this.lastCloseReason = reason;
    this.socket = undefined;
    this.buffer = "";
    for (const [key, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(key);
    }
  }

  /** Forward one JSON-RPC request and resolve with the whole response frame. */
  request(id: string | number, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<{ result?: unknown; error?: { code?: number; message?: string } }> {
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (!socket || socket.destroyed) {
        reject(new Error("bridge is not connected" + (this.lastCloseReason ? ": " + this.lastCloseReason : "")));
        return;
      }
      const key = String(id);
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error("timed out after " + timeoutMs + "ms waiting for " + method));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(key, { resolve: resolve as (message: unknown) => void, reject, timer });
      socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (err) => {
        if (!err) return;
        const entry = this.pending.get(key);
        if (!entry) return;
        this.pending.delete(key);
        clearTimeout(entry.timer);
        reject(err);
      });
    });
  }

  /** Fire-and-forget (notifications such as notifications/cancelled). */
  notify(method: string, params: Record<string, unknown>): void {
    if (!this.connected) return;
    this.socket?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  dispose(): void {
    const socket = this.socket;
    this.socket = undefined;
    if (!socket) return;
    try {
      socket.end();
    } catch {
      /* already gone */
    }
    setTimeout(() => socket.destroy(), 50).unref?.();
  }
}
