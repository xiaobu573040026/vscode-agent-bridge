import { requestFolder } from "./request-scope";
import { validateObject } from "./schema";
import type { Store } from "./store";
import type { ToolCallResult, ToolContext, ToolDefinition, ToolGroup, ToolPayload } from "./types";

const SECRET_KEYS = ["token", "password", "secret", "authorization", "apiKey", "api_key"];

/**
 * Every tool result passes through a character budget. A model that receives a
 * 100k-line file whole has lost the turn: the answer is somewhere inside, but so
 * is everything else. The budget keeps the head (where structure usually is)
 * and the tail (where errors and summaries usually are) and says exactly how
 * much was dropped, with the narrow parameters that would avoid the drop.
 */
export const DEFAULT_RESULT_BUDGET = 40000;

export function clipResult(text: string, budget = DEFAULT_RESULT_BUDGET): string {
  if (budget <= 0 || text.length <= budget) return text;
  const keepHead = Math.floor(budget * 0.6);
  const note = "\n…[已截断 " + (text.length - budget) + " 字符：原 " + text.length + " 字符，保留头 " + keepHead + " + 尾 " + (budget - keepHead) + "；用更窄的参数（startLine/endLine、maxChars、include、filePaths、maxResults）收窄，不要重跑同一条宽查询]…\n";
  const keepTail = Math.max(0, budget - keepHead - note.length);
  return text.slice(0, keepHead) + note + (keepTail ? text.slice(text.length - keepTail) : "");
}

/**
 * Shell patterns that must be confirmed by a human even when the profile set
 * `security.approvalMode: never`. "never" is an opt-out for the ordinary
 * destructive gate, not a licence to hand a model an irreversible command.
 */
const DANGEROUS_SHELL: Array<[RegExp, string]> = [
  // `rm -rf build` is routine; `rm -rf /` is not, so rm is parsed in rmReason()
  // instead of being matched by one greedy regex.
  [/\bformat\s+(?:[a-z]:[\\/]?|\\\\[.?]\\|\/dev\/|\/mnt\/)/i, "磁盘格式化"],
  [/\bmkfs(?:\.\w+)?\b|\bfdisk\b|\bdiskpart\b|\bsgdisk\b/i, "磁盘分区/格式化"],
  [/\b(?:shutdown|reboot|poweroff|halt)\b/i, "关机/重启"],
  [/\btaskkill\b[^\n]*\/f\b/i, "强制结束进程"],
  [/\b(?:Remove-Item|rmdir|del)\b[^\n]*(?:-Recurse|-r\b)[^\n]*(?:-Force|-f\b)/i, "递归强制删除"],
  [/\bgit\s+push\b[^\n]*(?:--force\b|-f\b)/i, "强制推送"],
  [/\bfastboot\s+(?:flash|erase|format|oem)\b/i, "刷写分区/擦除"],
  [/\badb\s+shell\s+rm\s+-rf\b/i, "设备端递归删除"],
  [/\b:\(\)\s*\{[^}]*\}\s*;\s*:/i, "fork bomb"],
];

/** Recursive+force deletion of a root-ish target, which no build cleanup needs. */
function rmReason(command: string): string | undefined {
  const match = /\brm\s+([^\n;|&]+)/i.exec(command);
  if (!match) return undefined;
  const args = match[1].trim().split(/\s+/);
  const flags = args.filter((a) => /^-{1,2}[a-zA-Z]+$/.test(a));
  const recursive = flags.some((f) => /^-{1,2}(?=[a-z-]*r)/i.test(f) || f === "--recursive");
  const force = flags.some((f) => /^-{1,2}(?=[a-z-]*f)/i.test(f) || f === "--force");
  if (!recursive || !force) return undefined;
  const targets = args.filter((a) => !a.startsWith("-"));
  const dangerous = targets.some((t) => t === "*" || t === "/*" || /^(?:\/|~|[a-z]:[\\/]|\.{1,2}$)/i.test(t));
  return dangerous ? "递归强制删除" : undefined;
}

/** Writing to a bare block device has no undo and no confirmation prompt. */
function ddReason(command: string): string | undefined {
  return /\bdd\b[^\n]*\bof=\/dev\/\S+/i.test(command) ? "裸设备覆写" : undefined;
}

export function dangerousCommandReason(command: string): string | undefined {
  const parsed = rmReason(command) ?? ddReason(command);
  if (parsed) return parsed;
  const hit = DANGEROUS_SHELL.find(([re]) => re.test(command));
  return hit?.[1];
}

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
  /** Character budget applied to every tool result (0 disables clipping). */
  private resultBudget = DEFAULT_RESULT_BUDGET;
  /** Explicit opt-out for the hard confirmation gate on dangerous shell text. */
  private dangerousCommandBypass = false;

  constructor(private store: Store) {}

  setResultBudget(chars: number): void {
    this.resultBudget = Number.isFinite(chars) && chars >= 0 ? chars : DEFAULT_RESULT_BUDGET;
  }

  setDangerousCommandBypass(bypass: boolean): void {
    this.dangerousCommandBypass = bypass;
  }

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
      return this.finish(name, ctx, started, false, "工具 " + name + " 所在的 '" + def.group + "' 分组已关闭。请在智能体桥面板里打开该工具，或修改设置 vsab.tools." + def.group);
    }

    let args: Record<string, unknown>;
    try {
      args = validateObject(def.inputSchema, rawArgs ?? {});
    } catch (err) {
      return this.finish(name, ctx, started, false, "invalid arguments: " + (err as Error).message);
    }

    try {
      if (ctx.signal?.aborted) {
        return this.finish(name, ctx, started, false, "tool " + name + " was cancelled before it started");
      }
      const hazard = this.hardGate(def, args);
      if (hazard) {
        const ok = await ctx.requireApproval(name + " 需要人工确认（" + hazard + "）: " + summarizeArgs(args));
        if (!ok) return this.finish(name, ctx, started, false, "denied: " + name + " was blocked by the hard gate (" + hazard + ")");
      } else if (!(await this.approved(def, args, ctx))) {
        return this.finish(name, ctx, started, false, "tool " + name + " was denied（用户点了拒绝，或审批超时无人响应；见 VS Code 警告）");
      }
      if (ctx.signal?.aborted) {
        return this.finish(name, ctx, started, false, "tool " + name + " was cancelled while awaiting approval");
      }
      // Bind the request to its folder so services resolve relative paths against
      // the root this client is connected to, not the focused editor's root.
      const payload = await requestFolder.run(ctx.workspaceFolder, () => def.handler(args, ctx));
      return this.finish(name, ctx, started, true, this.clip(toText(payload)), undefined, summarizeArgs(args));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return this.finish(name, ctx, started, false, "tool " + name + " failed: " + message, message);
    }
  }

  /**
   * The registry, not individual handlers, enforces the approval policy: a tool
   * flagged dangerous must never reach its handler unconfirmed. "always" also
   * gates every mutating group; "never" is an explicit opt-out.
   */
  private async approved(def: ToolDefinition, args: Record<string, unknown>, ctx: ToolContext): Promise<boolean> {
    const mode = ctx.approvalMode ?? "destructive-only";
    if (mode === "never") return true;
    // "destructive-only" leaves the run group to hardGate(): that gate already judged
    // the shell text itself, and asking twice made every `npm test` sit on a
    // notification that nobody answers in an agent session.
    const gated =
      mode === "always" ? def.dangerous || def.group === "edit" || def.group === "run" : def.dangerous && def.group !== "run";
    if (!gated) return true;
    return ctx.requireApproval(def.name + " " + summarizeArgs(args));
  }

  /**
   * A gate that `approvalMode: never` cannot turn off: shell text that is
   * irreversible by nature (recursive force delete, mkfs, fastboot flash…).
   * Returns the human-readable hazard, or undefined when the call is ordinary.
   */
  private hardGate(def: ToolDefinition, args: Record<string, unknown>): string | undefined {
    if (this.dangerousCommandBypass) return undefined;
    if (def.name !== "execute_command" && def.group !== "run") return undefined;
    const command = typeof args.command === "string" ? args.command : undefined;
    if (!command) return undefined;
    return dangerousCommandReason(command);
  }

  private clip(text: string): string {
    const budget = this.resultBudget;
    if (budget <= 0 || text.length <= budget) return text;
    // Splicing a head and a tail into JSON produces invalid JSON, so a structured
    // result degrades to a truncation object with a preview instead of garbage.
    const head = text.trimStart().slice(0, 1);
    if (head === "{" || head === "[") {
      return JSON.stringify({
        truncated: true,
        originalChars: text.length,
        budget,
        preview: text.slice(0, Math.max(0, budget - 900)),
        note: "结果超过字符预算，已只保留开头。用更窄的参数（startLine/endLine、maxChars、filePaths、maxResults）重新取，不要重跑同一条宽查询。",
      });
    }
    return clipResult(text, budget);
  }

  private finish(
    name: string,
    ctx: ToolContext,
    started: number,
    ok: boolean,
    text: string,
    error?: string,
    summary?: string,
  ): ToolCallResult {
    const durationMs = Date.now() - started;
    this.store.record({
      at: Date.now(),
      client: ctx.client,
      tool: name,
      ok,
      durationMs,
      // Audit the request, never the file content the tool happened to read.
      summary: summary ?? (ok ? text.slice(0, 200) : summarizeArgs({ error: error ?? text })),
      error,
    });
    return { ok, text, isError: !ok, durationMs };
  }
}
