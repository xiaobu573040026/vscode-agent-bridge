import { validateObject } from "./schema";
import type { Store } from "./store";
import type { ToolCallResult, ToolContext, ToolDefinition, ToolGroup, ToolPayload } from "./types";

const SECRET_KEYS = ["token", "password", "secret", "authorization", "apiKey", "api_key"];

export function summarizeArgs(args: Record<string, unknown>, maxLen = 160): string {
  try {
    const clone: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      clone[k] = SECRET_KEYS.some((s) => k.toLowerCase().includes(s.toLowerCase())) ? "***" : v;
    }
    const text = JSON.stringify(clone);
    return text.length > maxLen ? text.slice(0, maxLen) + "..." : text;
  } catch {
    return "<unserializable>";
  }
}

function toText(payload: ToolPayload): string {
  if (typeof payload === "string") return payload;
  if (payload === undefined || payload === null) return "ok";
  try {
    return JSON.stringify(payload, null, 2) ?? String(payload);
  } catch {
    return String(payload);
  }
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  private disabled = new Set<string>();

  constructor(private store: Store) {}

  /** Tool names switched off individually (vsab.disabledTools). */
  setDisabled(names: string[]): void {
    this.disabled = new Set(names);
  }

  isDisabled(name: string): boolean {
    return this.disabled.has(name);
  }

  register(...defs: ToolDefinition[]): void {
    for (const def of defs) {
      if (this.tools.has(def.name)) throw new Error("duplicate tool name: " + def.name);
      this.tools.set(def.name, def);
    }
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  all(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  /** Tools whose group is enabled. */
  enabled(groups: ReadonlySet<ToolGroup>): ToolDefinition[] {
    return this.all().filter((t) => groups.has(t.group) && !this.disabled.has(t.name));
  }

  /** Tool listing in MCP shape. */
  listTools(groups: ReadonlySet<ToolGroup>): Array<{ name: string; title: string; description: string; inputSchema: Record<string, unknown> }> {
    return this.enabled(groups).map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: { ...t.inputSchema, type: "object" as const },
    }));
  }

  async call(
    name: string,
    rawArgs: Record<string, unknown>,
    ctx: ToolContext,
    groups: ReadonlySet<ToolGroup>,
  ): Promise<ToolCallResult> {
    const started = Date.now();
    const def = this.tools.get(name);
    if (!def) {
      return this.finish(name, ctx, started, false, "unknown tool: " + name + ". Available: " + this.enabled(groups).map((t) => t.name).join(", "));
    }
    if (this.disabled.has(name)) {
      return this.finish(name, ctx, started, false, "tool " + name + " is switched off individually (vsab.disabledTools)");
    }
    if (!groups.has(def.group)) {
      return this.finish(name, ctx, started, false, "tool " + name + " is disabled (group '" + def.group + "' is off). Enable it in the Agent Bridge panel or via vsab.tools." + def.group);
    }

    let args: Record<string, unknown>;
    try {
      args = validateObject(def.inputSchema, rawArgs ?? {});
    } catch (err) {
      return this.finish(name, ctx, started, false, "invalid arguments: " + (err as Error).message);
    }

    try {
      const payload = await def.handler(args, ctx);
      return this.finish(name, ctx, started, true, toText(payload));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return this.finish(name, ctx, started, false, "tool " + name + " failed: " + message, message);
    }
  }

  private finish(
    name: string,
    ctx: ToolContext,
    started: number,
    ok: boolean,
    text: string,
    error?: string,
  ): ToolCallResult {
    const durationMs = Date.now() - started;
    this.store.record({
      at: Date.now(),
      client: ctx.client,
      tool: name,
      ok,
      durationMs,
      summary: ok ? text.slice(0, 200) : summarizeArgs({ error: error ?? text }),
      error,
    });
    return { ok, text, isError: !ok, durationMs };
  }
}
