import * as fs from "fs";
import * as net from "net";
import { handleBody } from "./rpc";
import type { RpcHost } from "./rpc";

interface Connection {
  socket: net.Socket;
  client: string;
  buffer: string;
  since: number;
}

export class PipeServer {
  private server?: net.Server;
  private conns = new Set<Connection>();
  private path: string;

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

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (process.platform !== "win32" && this.path.includes("/") && fs.existsSync(this.path)) {
        try {
          fs.unlinkSync(this.path);
        } catch {
          /* ignore stale socket */
        }
      }
      const server = net.createServer((socket) => this.onConnection(socket));
      server.on("error", (err) => reject(err));
      server.listen(this.path, () => {
        this.server = server;
        this.log("pipe listening on " + this.path);
        resolve();
      });
    });
  }

  private onConnection(socket: net.Socket): void {
    const conn: Connection = {
      socket,
      client: "pipe:" + (socket.remoteAddress ?? "local"),
      buffer: "",
      since: Date.now(),
    };
    this.conns.add(conn);

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      conn.buffer += chunk;
      let index = conn.buffer.indexOf("\n");
      while (index >= 0) {
        const line = conn.buffer.slice(0, index).trim();
        conn.buffer = conn.buffer.slice(index + 1);
        if (line) void this.dispatch(line, conn);
        index = conn.buffer.indexOf("\n");
      }
    });
    socket.on("close", () => this.conns.delete(conn));
    socket.on("error", () => this.conns.delete(conn));
  }

  private async dispatch(line: string, conn: Connection): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      conn.socket.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n");
      return;
    }
    try {
      const response = await handleBody(parsed, this.host, conn.client);
      if (response !== undefined) conn.socket.write(JSON.stringify(response) + "\n");
    } catch (err) {
      conn.socket.write(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: (err as Error).message } }) + "\n",
      );
    }
  }

  stop(): Promise<void> {
    for (const conn of this.conns) conn.socket.destroy();
    this.conns.clear();
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => {
        if (process.platform !== "win32") {
          try {
            fs.unlinkSync(this.path);
          } catch {
            /* ignore */
          }
        }
        this.server = undefined;
        resolve();
      });
    });
  }
}
