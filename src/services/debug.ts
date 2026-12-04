import * as vscode from "vscode";
import { activeFolder } from "./workspace";

export interface DebugState {
  active: boolean;
  name?: string;
  type?: string;
  stoppedThreads?: number;
  breakpoints: number;
}

export function debugState(): DebugState {
  const session = vscode.debug.activeDebugSession;
  return {
    active: !!session,
    name: session?.name,
    type: session?.type,
    breakpoints: vscode.debug.breakpoints.length,
  };
}

export async function startDebug(opts: {
  name?: string;
  type?: string;
  request?: string;
  program?: string;
  args?: string[];
  cwd?: string;
  configuration?: Record<string, unknown>;
  noDebug?: boolean;
}): Promise<{ started: boolean; session?: string }> {
  const folder = activeFolder();
  let config: vscode.DebugConfiguration;

  if (opts.configuration) {
    config = { ...opts.configuration } as vscode.DebugConfiguration;
  } else if (opts.name) {
    const found = vscode.workspace
      .getConfiguration("launch", folder?.uri)
      .get<vscode.DebugConfiguration[]>("configurations", [])
      .find((c) => c.name === opts.name);
    if (!found) throw new Error("launch configuration not found: " + opts.name);
    config = found;
  } else if (opts.type) {
    config = {
      type: opts.type,
      request: opts.request ?? "launch",
      name: "agent-bridge: " + opts.type,
      program: opts.program,
      args: opts.args,
      cwd: opts.cwd ?? folder?.uri.fsPath,
    } as vscode.DebugConfiguration;
  } else {
    throw new Error("provide name, type or a full configuration object");
  }

  const started = await vscode.debug.startDebugging(folder, config, { noDebug: opts.noDebug });
  return { started, session: vscode.debug.activeDebugSession?.name };
}

export async function stopDebug(): Promise<{ stopped: boolean }> {
  const session = vscode.debug.activeDebugSession;
  if (!session) return { stopped: false };
  await vscode.debug.stopDebugging(session);
  return { stopped: true };
}

export async function setBreakpoints(file: string, lines: number[], enabled = true): Promise<{ count: number }> {
  const uri = vscode.Uri.file(file);
  const points = lines.map((line) => new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(Math.max(0, line - 1), 0)), enabled));
  vscode.debug.addBreakpoints(points);
  return { count: points.length };
}
