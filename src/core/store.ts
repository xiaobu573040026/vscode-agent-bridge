import type { AuditEntry, ToolStat } from "./types";

/** Ring buffer of audit entries plus per-tool statistics. Survives panel reloads, not restarts. */
export class Store {
  private entries: AuditEntry[] = [];
  private stats = new Map<string, ToolStat>();
  private maxEntries: number;
  private startedAt = Date.now();

  constructor(maxEntries = 500) {
    this.maxEntries = Math.max(50, maxEntries);
  }

  setMaxEntries(n: number): void {
    this.maxEntries = Math.max(50, n);
    this.trim();
  }

  private trim(): void {
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
  }

  record(entry: AuditEntry): void {
    this.entries.push(entry);
    this.trim();

    const stat = this.stats.get(entry.tool) ?? { calls: 0, errors: 0, totalMs: 0, lastAt: 0, samples: [] };
    stat.calls += 1;
    stat.totalMs += entry.durationMs;
    stat.lastAt = entry.at;
    if (!entry.ok) stat.errors += 1;
    stat.samples.push(entry.durationMs);
    if (stat.samples.length > 200) stat.samples.splice(0, stat.samples.length - 200);
    this.stats.set(entry.tool, stat);
  }

  audit(): AuditEntry[] {
    return this.entries.slice();
  }

  statsSnapshot(): Record<string, { calls: number; errors: number; avgMs: number; p95Ms: number; lastAt: number }> {
    const out: Record<string, { calls: number; errors: number; avgMs: number; p95Ms: number; lastAt: number }> = {};
    for (const [name, stat] of this.stats) {
      const sorted = stat.samples.slice().sort((a, b) => a - b);
      const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
      out[name] = {
        calls: stat.calls,
        errors: stat.errors,
        avgMs: stat.calls ? Math.round(stat.totalMs / stat.calls) : 0,
        p95Ms: p95,
        lastAt: stat.lastAt,
      };
    }
    return out;
  }

  uptimeMs(): number {
    return Date.now() - this.startedAt;
  }

  totalCalls(): number {
    let n = 0;
    for (const stat of this.stats.values()) n += stat.calls;
    return n;
  }

  totalErrors(): number {
    let n = 0;
    for (const stat of this.stats.values()) n += stat.errors;
    return n;
  }

  reset(): void {
    this.entries = [];
    this.stats.clear();
  }
}
