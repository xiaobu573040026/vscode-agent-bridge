import * as http from "http";
import { handleBody } from "./rpc";
import type { RpcHost } from "./rpc";

export interface HttpOptions {
  port: number;
  host?: string;
  token?: string;
}

export class HttpServer {
  private server?: http.Server;
  private actualPort = 0;
  private conns = 0;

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

  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => void this.onRequest(req, res));
      server.on("error", (err) => reject(err));
      server.listen(this.options.port, this.options.host ?? "127.0.0.1", () => {
        const addr = server.address();
        this.actualPort = typeof addr === "object" && addr ? addr.port : this.options.port;
        this.server = server;
        this.log("http listening on " + this.address);
        resolve(this.actualPort);
      });
    });
  }

  private cors(res: http.ServerResponse): void {
    res.setHeader("Access-Control-Allow-Origin", "*");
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
    this.cors(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    if (!this.authorized(req)) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const url = req.url ?? "/";
    if (url !== "/mcp" && url !== "/mcp/") {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found, use POST /mcp" }));
      return;
    }
    if (req.method === "GET") {
      res.writeHead(405, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: "SSE stream is not implemented; POST JSON-RPC to this endpoint instead",
          hint: "Configure the client with transport=http and url=" + this.address,
        }),
      );
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    await new Promise<void>((resolve) => req.on("end", () => resolve()));

    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
      return;
    }

    this.conns += 1;
    try {
      const client = "http:" + (req.socket.remoteAddress ?? "local");
      const response = await handleBody(body, this.host, client);
      if (response === undefined) {
        res.writeHead(202).end();
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(response));
      }
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: (err as Error).message } }),
      );
    } finally {
      this.conns = Math.max(0, this.conns - 1);
    }
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => {
        this.server = undefined;
        resolve();
      });
    });
  }
}
