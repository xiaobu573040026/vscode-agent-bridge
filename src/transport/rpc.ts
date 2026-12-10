import type { ToolRegistry } from "../core/registry";
import type { ToolContext, ToolGroup } from "../core/types";
import { recordToolCall } from "../core/usage";

export const SERVER_NAME = "vscode-agent-bridge";
// Read from package.json so the advertised version can never drift from the
// manifest again (0.1.1 shipped while serverInfo still said 0.1.0).
const manifest = require("../../package.json") as { version: string };
export const SERVER_VERSION: string = manifest.version;
export const PROTOCOL_VERSION = "2025-06-18";
/**
 * Protocol revisions this server actually implements. 2024-11-05 is absent on
 * purpose: that revision's HTTP transport is an SSE pair (GET stream + POST),
 * which this server does not provide — advertising it made old clients
 * negotiate and then fail on startup.
 */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"];

export interface RpcHost {
  registry: ToolRegistry;
  groups(): ReadonlySet<ToolGroup>;
  makeContext(client: string, signal?: AbortSignal, approvalMode?: string): ToolContext;
}

/**
 * In-flight tools/call controllers, keyed by client and request id, so
 * notifications/cancelled can abort the work instead of only suppressing the
 * response (which used to leave propose_edit writing files and execute_command
 * running to completion).
 */
const activeCalls = new Map<string, AbortController>();

function callKey(client: string, id: unknown): string {
  return client + "|" + String(id);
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

/** True when the frame carries an id we must answer. */
function hasId(message: JsonRpcRequest): boolean {
  return message.id !== undefined && message.id !== null;
}

/**
 * Handle one JSON-RPC message. Returns undefined when no response is due —
 * notifications must never be answered, and an id of null cannot be matched by
 * the client, so it is treated as a notification too.
 */
export async function handleMessage(message: JsonRpcRequest, host: RpcHost, client: string): Promise<unknown | undefined> {
  const id = message.id;
  const answer = hasId(message);
  const method = message.method ?? "";
  const params = message.params ?? {};

  if (!method) return answer ? fail(id, -32600, "invalid request: missing method") : undefined;

  switch (method) {
    case "initialize": {
      // Echo a revision only when it is one we actually implement; claiming an
      // arbitrary client string would promise semantics this server lacks.
      const requested = params.protocolVersion as string | undefined;
      const negotiated = requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION;
      return answer
        ? ok(id, {
            protocolVersion: negotiated,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            instructions:
              "VS Code semantic backend. Prefer get_diagnostics over running a compiler, get_symbol_info over reading whole files, " +
              "and propose_edit over blind writes when a human is watching.",
          })
        : undefined;
    }

    case "notifications/initialized":
      return undefined;

    case "notifications/cancelled": {
      const requestId = params.requestId as string | number | undefined;
      if (requestId !== undefined && requestId !== null) {
        activeCalls.get(callKey(client, requestId))?.abort();
      }
      return undefined;
    }

    case "ping":
      return answer ? ok(id, {}) : undefined;

    case "tools/list":
      return answer ? ok(id, { tools: host.registry.listTools(host.groups()) }) : undefined;

    case "tools/call": {
      const name = params.name as string;
      // Counted before dispatch so a tool that keeps failing still shows up in usage.
      recordToolCall(name);
      const args = (params.arguments as Record<string, unknown>) ?? {};
      const controller = new AbortController();
      const key = callKey(client, id);
      // A notification-style tools/call has no id, so it cannot be cancelled;
      // register it anyway so two clients cannot collide on the same key.
      if (answer) activeCalls.set(key, controller);
      try {
        const requestedMode = typeof params.approvalMode === "string" ? params.approvalMode : undefined;
        const result = await host.registry.call(name, args, host.makeContext(client, controller.signal, requestedMode), host.groups());
        return answer ? ok(id, { content: [{ type: "text", text: result.text }], isError: result.isError }) : undefined;
      } finally {
        if (answer) activeCalls.delete(key);
      }
    }

    case "resources/list":
      return answer ? ok(id, { resources: [] }) : undefined;

    case "prompts/list":
      return answer ? ok(id, { prompts: [] }) : undefined;

    case "logging/setLevel":
      return answer ? ok(id, {}) : undefined;

    default:
      return answer ? fail(id, -32601, "method not found: " + method) : undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Handle a parsed body that may be a single message, a batch, or junk. */
export async function handleBody(body: unknown, host: RpcHost, client: string): Promise<unknown | undefined> {
  if (Array.isArray(body)) {
    if (!body.length) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: empty batch" } };
    const responses: unknown[] = [];
    for (const item of body) {
      // A single junk entry used to throw and take the whole batch (and its
      // other, valid responses) down with it.
      if (!isObject(item)) {
        responses.push(fail(null, -32600, "invalid request: batch entries must be objects"));
        continue;
      }
      let res: unknown;
      try {
        res = await handleMessage(item as JsonRpcRequest, host, client);
      } catch (err) {
        // One failing entry used to reject the whole batch, losing the ids of the
        // valid entries too (measured: a batch of three returned only id:null).
        const entry = item as JsonRpcRequest;
        res = fail(entry.id, -32603, (err as Error).message);
      }
      if (res !== undefined) responses.push(res);
    }
    return responses.length ? responses : undefined;
  }
  if (typeof body === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch (err) {
      return fail(null, -32700, "parse error: " + (err as Error).message);
    }
    return handleBody(parsed, host, client);
  }
  if (!isObject(body)) return fail(null, -32600, "invalid request: expected an object or an array");
  return handleMessage(body as JsonRpcRequest, host, client);
}
