/**
 * Per-session tool usage counters.
 *
 * "Is the agent actually using these tools?" used to be unanswerable: the bridge
 * recorded nothing but free-form log lines. Counting calls in memory and exposing the
 * counts as a tool turns that question into a number, so both a human and the agent can
 * check it instead of arguing about it.
 */

export interface UsageSnapshot {
  /** ISO timestamp of the first recorded call in this session, or null when unused. */
  since: string | null;
  /** Total calls recorded since activation / the last reset. */
  total: number;
  /** Calls per tool name, highest first. */
  byTool: { tool: string; calls: number }[];
}

const counts = new Map<string, number>();
let since: string | null = null;

export function recordToolCall(tool: string): void {
  if (!tool) return;
  since ??= new Date().toISOString();
  counts.set(tool, (counts.get(tool) ?? 0) + 1);
}

export function usageSnapshot(limit = 50): UsageSnapshot {
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  const byTool = [...counts.entries()]
    .map(([tool, calls]) => ({ tool, calls }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool))
    .slice(0, Math.max(1, limit));
  return { since, total, byTool };
}

export function resetUsage(): void {
  counts.clear();
  since = null;
}
