import * as vscode from "vscode";
import { config } from "./workspace";

export function allowlist(): string[] {
  return config().get<string[]>("security.commandAllowlist", []);
}

export function isAllowed(command: string): boolean {
  const list = allowlist();
  if (!list.length) return false;
  return list.some((pattern) => {
    if (pattern === command) return true;
    if (!pattern.includes("*")) return false;
    const regex = new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
    return regex.test(command);
  });
}

export async function listCommands(filter?: string, max = 200): Promise<Array<{ id: string; title: string }>> {
  const all = await vscode.commands.getCommands(true);
  const needle = (filter ?? "").toLowerCase();
  return all
    .filter((id) => !needle || id.toLowerCase().includes(needle))
    .slice(0, Math.max(1, Math.min(1000, max)))
    .map((id) => ({ id, title: id }));
}

export async function execute(command: string, args?: unknown[]): Promise<{ result: unknown }> {
  if (!isAllowed(command)) {
    throw new Error(
      "command not in vsab.security.commandAllowlist: " + command + ". Allowed: " + (allowlist().join(", ") || "<empty>"),
    );
  }
  const result = await vscode.commands.executeCommand(command, ...(args ?? []));
  return { result: result === undefined ? null : (result as unknown) };
}
