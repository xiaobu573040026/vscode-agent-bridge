import type { ToolRegistry } from "../core/registry";
import type { ToolContext, ToolGroup } from "../core/types";

export const SERVER_NAME = "vscode-agent-bridge";
// Read from package.json so the advertised version can never drift from the
// manifest again (0.1.1 shipped while serverInfo still said 0.1.0).
const manifest = require("../../package.json") as { version: string };
export const SERVER_VERSION: string = manifest.version;
export const PROTOCOL_VERSION = "2025-06-18";

export interface RpcHost {
  registry: ToolRegistry;
  groups(): ReadonlySet<ToolGroup>;
  makeContext(client: string): ToolContext;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function ok(id: string | number | null | undefined, result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function fail(id: string | number | null | undefined, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

/** Handle one JSON-RPC message. Returns undefined for notifications (no response). */
export async function handleMessage(message: JsonRpcRequest, host: RpcHost, client: string): Promise<unknown | undefined> {
  const id = message.id;
  const method = message.method ?? "";
  const params = message.params ?? {};

  if (!method) return fail(id, -32600, "invalid request: missing method");
  const isNotification = id === undefined || id === null;

  switch (method) {
    case "initialize":
      return ok(id, {
        protocolVersion: (params.protocolVersion as string) || PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions:
          "VS Code semantic backend. Prefer get_diagnostics over running a compiler, get_symbol_info over reading whole files, " +
          "and propose_edit over blind writes when a human is watching.",
      });

    case "notifications/initialized":
    case "notifications/cancelled":
      return undefined;

    case "ping":
      return ok(id, {});

    case "tools/list":
      return ok(id, { tools: host.registry.listTools(host.groups()) });

    case "tools/call": {
      const name = params.name as string;
      const args = (params.arguments as Record<string, unknown>) ?? {};
      const result = await host.registry.call(name, args, host.makeContext(client), host.groups());
      return ok(id, { content: [{ type: "text", text: result.text }], isError: result.isError });
    }

    case "resources/list":
      return ok(id, { resources: [] });

    case "prompts/list":
      return ok(id, { prompts: [] });

    case "logging/setLevel":
      return isNotification ? undefined : ok(id, {});

    default:
      if (isNotification) return undefined;
      return fail(id, -32601, "method not found: " + method);
  }
}

/** Handle a parsed body that may be a single message or a batch. */
export async function handleBody(body: unknown, host: RpcHost, client: string): Promise<unknown | undefined> {
  if (Array.isArray(body)) {
    const responses: unknown[] = [];
    for (const item of body) {
      const res = await handleMessage(item as JsonRpcRequest, host, client);
      if (res !== undefined) responses.push(res);
    }
    return responses.length ? responses : undefined;
  }
  if (typeof body === "string") {
    return handleBody(JSON.parse(body), host, client);
  }
  return handleMessage(body as JsonRpcRequest, host, client);
}
