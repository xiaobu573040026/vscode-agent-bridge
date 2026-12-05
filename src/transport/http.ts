import * as http from "http";
import { handleBody } from "./rpc";
import type { RpcHost } from "./rpc";

/** Largest JSON-RPC body accepted on POST /mcp. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;
// Early refusals drain the request instead of closing the socket (see reject());
// this cap stops a client from making that drain unbounded.
const MAX_DRAIN_BYTES = 32 * 1024 * 1024;

export interface HttpOptions {
  port: number;
  host?: string;
  token?: string;
}

/** Best-effort id from a body we could not fully process. */
function requestId(body: unknown): string | number | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const raw = (body as { id?: unknown }).id;
  return typeof raw === "string" || typeof raw === "number" ? raw : null;
}

export class HttpServer {
  private server?: http.Server;
  private actualPort = 0;
  private conns = 0;
  /** See PipeServer: start() is fire-and-forget from extension.ts, so stop() may
   * arrive while listen() is still pending and otherwise leave an orphan. */
  private starting?: Promise<number>;
  private stopping?: Promise<void>;

  constructor(
    private options: HttpOptions,
    private host: RpcHost,
    private log: (msg: string) => void,
  ) {}

  get port(): number {
    return this.actualPort;
  }

  get address(): string {
    return "http://127.0.0.1:" + this.actualPort + "/mcp";
  }

  connections(): number {
    return this.conns;
  }

  async start(): Promise<number> {
    if (this.server) return this.actualPort;
    if (this.starting) return this.starting;
    if (this.stopping) await this.stopping;
    this.starting = this.startOnce();
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async startOnce(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => void this.onRequest(req, res));
      const onStartupError = (err: Error) => reject(err);
      server.once("error", onStartupError);
      server.listen(this.options.port, this.options.host ?? "127.0.0.1", () => {
        server.off("error", onStartupError);
        server.on("error", (err) => this.log("http server error: " + err.message));
        const addr = server.address();
        this.actualPort = typeof addr === "object" && addr ? addr.port : this.options.port;
        this.server = server;
        resolve();
      });
    });
    this.log("http listening on " + this.address);
    return this.actualPort;
  }

  /**
   * Refuse a request early. The body is drained, not the socket closed: answering
   * without reading the body leaves unread bytes on a keep-alive socket, and the
   * client's NEXT request on that socket then hangs forever (observed with the
   * 403/413 paths before this helper existed). Closing instead of draining makes
   * the client see a reset before it can read the answer, which is why 413 used to
   * be flaky under a large upload.
   */
  private reject(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    headers: Record<string, string> = {},
  ): void {
    // req.destroyed is true once the body is fully consumed (autoDestroy), so it is
    // not a disconnect signal; a closed socket is.
    if (res.headersSent || req.socket.destroyed) return;
    let drained = 0;
    req.on("data", (chunk: Buffer) => {
      drained += chunk.length;
      if (drained > MAX_DRAIN_BYTES) req.destroy();
    });
    req.resume();
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(payload));
  }

  private cors(res: http.ServerResponse, origin: string | undefined): void {
    // Only echo a concrete Origin. A wildcard would let any web page in the
    // user's browser drive this local server (tools include execute_command).
    if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "content-type, authorization, mcp-session-id, mcp-protocol-version");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
  }

  private authorized(req: http.IncomingMessage): boolean {
    const token = this.options.token;
    if (!token) return true;
    const header = req.headers["authorization"] ?? "";
    return typeof header === "string" && header.replace(/^Bearer\s+/i, "") === token;
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const debug = (msg: string) => {
      if (process.env.VSAB_DEBUG_HTTP) console.log("    [http] " + msg);
    };
    debug("enter " + req.method + " " + req.url + " origin=" + String(req.headers.origin));
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    // CORS headers go out before any refusal: a browser client that sees a 403
    // without them reports only an opaque CORS error and never the hint below.
    this.cors(res, origin);
    // Browsers are the only cross-origin callers. Without a token, a page could
    // otherwise POST to 127.0.0.1 and run tools on the user's machine.
    if (origin && !this.options.token) {
      this.reject(req, res, 403, { error: "cross-origin requests require vsab.http.token to be set" });
      return;
    }
    if (req.method === "OPTIONS") {
      req.resume();
      res.writeHead(204).end();
      return;
    }
    if (!this.authorized(req)) {
      // WWW-Authenticate is required by RFC 7235; MCP clients use it to tell
      // "wrong token" from "no endpoint here".
      this.reject(req, res, 401, { error: "unauthorized" }, { "WWW-Authenticate": 'Bearer realm="vscode-agent-bridge"' });
      return;
    }
    // Parse the path instead of string-comparing the raw URL: a client appending
    // ?session=... used to hit a 404 here.
    let pathname = req.url ?? "/";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      /* keep the raw value; the comparison below rejects it */
    }
    if (pathname !== "/mcp" && pathname !== "/mcp/") {
      this.reject(req, res, 404, { error: "not found, use POST /mcp" });
      return;
    }
    if (req.method !== "POST") {
      this.reject(
        req,
        res,
        405,
        {
          error: "only POST is implemented on /mcp",
          hint: "this server does not stream SSE; configure transport=http, url=" + this.address,
        },
        { Allow: "POST, OPTIONS" },
      );
      return;
    }

    debug("reading body, alreadyEnded=" + req.readableEnded + " complete=" + req.complete);
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    let aborted = false;
    await new Promise<void>((resolve) => {
      req.on("data", (chunk: Buffer) => {
        if (tooLarge) return;
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          // destroy() never emits "end", so settle here instead of awaiting a
          // callback that would never fire.
          tooLarge = true;
          resolve();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve());
      req.on("aborted", () => {
        aborted = true;
        resolve();
      });
      req.on("close", () => resolve());
      req.on("error", () => {
        aborted = true;
        resolve();
      });
    });
    if (tooLarge) {
      this.reject(req, res, 413, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "request body exceeds " + MAX_BODY_BYTES + " bytes" },
      });
      return;
    }
    debug("body done tooLarge=" + tooLarge + " aborted=" + aborted + " size=" + size + " destroyed=" + req.destroyed);
    // req.destroyed becomes true as soon as the body is fully consumed (autoDestroy),
    // so it is NOT a disconnect signal; the socket is.
    if (aborted || req.socket.destroyed) return;

    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      this.reject(req, res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }

    this.conns += 1;
    try {
      const client = "http:" + (req.socket.remoteAddress ?? "local");
      debug("dispatching");
      const response = await handleBody(body, this.host, client);
      debug("dispatched, response=" + (response === undefined ? "undefined" : "object"));
      if (response === undefined) {
        res.writeHead(202).end();
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(response));
      }
    } catch (err) {
      // Keep the id: a 500 with id:null leaves the client waiting for its own
      // timeout even though we already know the call failed.
      res.writeHead(500, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: requestId(body), error: { code: -32603, message: (err as Error).message } }),
      );
    } finally {
      this.conns = Math.max(0, this.conns - 1);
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
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    // Keep-alive sockets keep close() from ever calling back on older Node.
    const closeAll = (server as unknown as { closeAllConnections?: () => void }).closeAllConnections;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      if (typeof closeAll === "function") closeAll.call(server);
    });
  }
}
