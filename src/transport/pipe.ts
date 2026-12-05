import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { handleBody } from "./rpc";
import type { RpcHost } from "./rpc";

/** Max bytes a single NDJSON frame may occupy before we drop the connection. */
const MAX_LINE_BUFFER = 8 * 1024 * 1024;
/** Max frames handled concurrently per connection; tools/call can be slow. */
const MAX_INFLIGHT = 8;
/** Max bytes we let pile up in one socket's write buffer before giving up. */
const MAX_PENDING_WRITE = 8 * 1024 * 1024;
/**
 * socket.write() returns false for ANY large frame, so a false return alone does
 * not mean the client stopped reading. Give the kernel this long to drain before
 * treating a still-full buffer as a dead client.
 */
const DRAIN_TIMEOUT_MS = 15_000;
/** Queued frames per connection; a client that fires and forgets gets refused here. */
const MAX_WAITERS = 1024;

interface Connection {
  socket: net.Socket;
  client: string;
  /** Raw bytes, not a string: length must mean bytes, not UTF-16 units. */
  buffer: Buffer;
  since: number;
  inflight: number;
  waiters: Array<() => void>;
  pendingBytes: number;
  drainTimer?: NodeJS.Timeout;
  closed: boolean;
}

/** An id that is safe to echo back, or null when the frame has none. */
function requestId(parsed: unknown): string | number | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const raw = (parsed as { id?: unknown }).id;
  return typeof raw === "string" || typeof raw === "number" ? raw : null;
}

/** A stale unix socket file makes listen() fail with EADDRINUSE, so probe first. */
function hasLiveServer(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createConnection(socketPath);
    const settle = (alive: boolean) => {
      probe.destroy();
      resolve(alive);
    };
    probe.once("connect", () => settle(true));
    probe.once("error", () => settle(false));
  });
}

export class PipeServer {
  private server?: net.Server;
  private conns = new Set<Connection>();
  private path: string;
  /** start()/stop() can overlap: a config change fires startServers() without
   * awaiting it, and dispose may stop mid-start. Track both so neither silently
   * loses a listener (an orphan listener also blocks the next start()). */
  private starting?: Promise<void>;
  private stopping?: Promise<void>;

  constructor(
    pipePath: string,
    private host: RpcHost,
    private log: (msg: string) => void,
  ) {
    this.path = pipePath;
  }

  get address(): string {
    return this.path;
  }

  connections(): number {
    return this.conns.size;
  }

  async start(): Promise<void> {
    if (this.server) return;
    if (this.starting) return this.starting;
    if (this.stopping) await this.stopping;
    this.starting = this.startOnce();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async startOnce(): Promise<void> {
    const isWindows = process.platform === "win32";
    if (!isWindows) {
      const dir = path.dirname(this.path);
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        throw new Error("cannot create the socket directory " + dir + ": " + (err as Error).message);
      }
    }
    // Probe on every platform: Windows named pipes answer a connect just like unix
    // sockets, and listen() alone reports a bare EADDRINUSE nobody can act on.
    if (await hasLiveServer(this.path)) {
      throw new Error(
        "another bridge instance is already listening on " + this.path + "; close the other VS Code window for this folder first",
      );
    }
    if (!isWindows && fs.existsSync(this.path)) {
      // Only a socket file nobody answers on may be removed; the live case was
      // handled above, because unlinking it would yank the endpoint from under a
      // healthy instance (two windows on one folder).
      try {
        fs.unlinkSync(this.path);
      } catch {
        /* stale socket we cannot remove; listen() will report why */
      }
    }
    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => this.onConnection(socket));
      const onStartupError = (err: Error) => reject(err);
      // Only the startup path may reject; afterwards an error here must be logged,
      // not swallowed by a Promise that already settled.
      server.once("error", onStartupError);
      server.listen(this.path, () => {
        server.off("error", onStartupError);
        server.on("error", (err) => this.log("pipe server error: " + err.message));
        this.server = server;
        resolve();
      });
    });
    this.log("pipe listening on " + this.path);
  }

  private onConnection(socket: net.Socket): void {
    const conn: Connection = {
      socket,
      client: "pipe:" + (socket.remoteAddress ?? "local"),
      buffer: Buffer.alloc(0),
      since: Date.now(),
      inflight: 0,
      waiters: [],
      pendingBytes: 0,
      closed: false,
    };
    this.conns.add(conn);

    socket.on("data", (chunk: Buffer) => {
      if (conn.closed) return;
      conn.buffer = conn.buffer.length ? Buffer.concat([conn.buffer, chunk]) : chunk;
      let index = conn.buffer.indexOf(10);
      while (index >= 0) {
        const rawLine = conn.buffer.subarray(0, index);
        conn.buffer = conn.buffer.subarray(index + 1);
        if (rawLine.length > MAX_LINE_BUFFER) {
          // A single frame larger than the cap must be refused, not parsed: the
          // buffer check below only sees unterminated data.
          this.oversize(conn, rawLine.length);
          return;
        }
        const line = rawLine.toString("utf8").trim();
        if (line) this.enqueue(line, conn);
        index = conn.buffer.indexOf(10);
      }
      if (conn.buffer.length > MAX_LINE_BUFFER) {
        // A client that never sends a newline would otherwise grow this without bound.
        this.oversize(conn, conn.buffer.length);
      }
    });
    socket.on("close", () => {
      conn.closed = true;
      this.conns.delete(conn);
    });
    socket.on("error", (err) => {
      this.log("pipe client error (" + conn.client + "): " + err.message);
      conn.closed = true;
      this.conns.delete(conn);
    });
  }

  /**
   * Refuse an oversized frame and hang up. end() flushes the error before FIN;
   * destroy() here would discard the buffered reply and the client would see only
   * a connection reset.
   */
  private oversize(conn: Connection, size: number): void {
    conn.closed = true;
    this.conns.delete(conn);
    for (const wake of conn.waiters.splice(0)) wake();
    conn.socket.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "frame exceeds " + MAX_LINE_BUFFER + " bytes (got " + size + ")" },
      }) + "\n",
    );
    setTimeout(() => conn.socket.destroy(), 1000).unref?.();
  }

  private close(conn: Connection): void {
    conn.closed = true;
    if (conn.drainTimer) clearTimeout(conn.drainTimer);
    conn.drainTimer = undefined;
    for (const wake of conn.waiters.splice(0)) wake();
    conn.socket.destroy();
  }

  /** Bound concurrency: a burst of tools/call must not fork the extension process. */
  private enqueue(line: string, conn: Connection): void {
    if (conn.closed) return;
    if (conn.inflight >= MAX_INFLIGHT) {
      if (conn.waiters.length >= MAX_WAITERS) {
        // Unbounded queueing lets one misbehaving client grow the extension host
        // without limit (measured: 20k queued frames, +6.9MB heap).
        this.write(conn, {
          jsonrpc: "2.0",
          id: requestId(JSON.parse(line) as unknown),
          error: { code: -32603, message: "too many queued requests (" + MAX_WAITERS + " already waiting)" },
        });
        return;
      }
      conn.waiters.push(() => this.enqueue(line, conn));
      return;
    }
    conn.inflight += 1;
    void this.dispatch(line, conn).finally(() => {
      conn.inflight -= 1;
      const next = conn.waiters.shift();
      if (next) next();
    });
  }

  private write(conn: Connection, payload: unknown): void {
    if (conn.closed || conn.socket.destroyed) return;
    const frame = JSON.stringify(payload) + "\n";
    const bytes = Buffer.byteLength(frame);
    if (conn.socket.write(frame)) {
      conn.pendingBytes = 0;
      return;
    }
    conn.pendingBytes += bytes;
    if (conn.drainTimer) return;
    conn.drainTimer = setTimeout(() => {
      conn.drainTimer = undefined;
      if (conn.closed || conn.socket.destroyed || conn.pendingBytes <= MAX_PENDING_WRITE) return;
      this.log("dropping a client that stopped reading: " + conn.client + " (" + conn.pendingBytes + " bytes queued)");
      this.close(conn);
    }, DRAIN_TIMEOUT_MS);
    conn.drainTimer.unref?.();
    conn.socket.once("drain", () => {
      if (conn.drainTimer) clearTimeout(conn.drainTimer);
      conn.drainTimer = undefined;
      conn.pendingBytes = 0;
    });
  }

  private async dispatch(line: string, conn: Connection): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.write(conn, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    // Keep the request id on internal errors: a client matches responses by id,
    // and an id of null leaves the original tools/call pending until timeout.
    const id = requestId(parsed);
    try {
      const response = await handleBody(parsed, this.host, conn.client);
      if (response !== undefined) this.write(conn, response);
    } catch (err) {
      this.write(conn, { jsonrpc: "2.0", id, error: { code: -32603, message: (err as Error).message } });
    }
  }

  async stop(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    if (this.stopping) return this.stopping;
    this.stopping = this.stopOnce();
    try {
      await this.stopping;
    } finally {
      this.stopping = undefined;
    }
  }

  private async stopOnce(): Promise<void> {
    for (const conn of [...this.conns]) this.close(conn);
    this.conns.clear();
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (process.platform !== "win32") {
      try {
        fs.unlinkSync(this.path);
      } catch {
        /* already gone */
      }
    }
  }
}
