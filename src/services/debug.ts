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
  /** 只给文件时的快捷方式：等价于 type=node + program=<file>。 */
  file?: string;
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
  } else if (opts.file) {
    config = {
      type: "node",
      request: "launch",
      name: "agent-bridge: node",
      program: opts.file,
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

export interface BreakpointSpec {
  line: number;
  enabled?: boolean;
  /** 条件表达式：为真才停（由调试器求值，语言相关）。 */
  condition?: string;
  /** 命中次数条件：`"5"` = 只在第 5 次命中时停，`"5-"` = 第 5 次之后每次都停。 */
  hitCondition?: string;
  /** logpoint：给了就不暂停，只把 `{expr}` 插值进调试控制台。 */
  logMessage?: string;
}

export async function setBreakpoints(
  file: string,
  lines: number[] = [],
  enabled = true,
  specs: BreakpointSpec[] = [],
): Promise<{ count: number }> {
  const uri = vscode.Uri.file(file);
  const all: BreakpointSpec[] = [
    ...lines.map((line) => ({ line })),
    ...specs,
  ];
  if (!all.length) {
    throw new Error("至少要给 lines（无条件断点）或 breakpoints（带条件）之一");
  }
  const points = all.map(
    (bp) =>
      new vscode.SourceBreakpoint(
        new vscode.Location(uri, new vscode.Position(Math.max(0, bp.line - 1), 0)),
        bp.enabled ?? enabled,
        bp.condition,
        bp.hitCondition,
        bp.logMessage,
      ),
  );
  vscode.debug.addBreakpoints(points);
  return { count: points.length };
}

/** 取第一个线程 id（continue/pause 都需要它）。 */
async function firstThreadId(session: vscode.DebugSession): Promise<number> {
  const t = await session.customRequest("threads");
  return (t?.threads ?? [])[0]?.id ?? 0;
}

/** 让当前线程继续跑（DAP `continue`）。不给 threadId 时取第一个线程。 */
export async function debugContinue(opts: { threadId?: number } = {}): Promise<{ continued: boolean; threadId: number }> {
  const session = await activeSession();
  const threadId = opts.threadId ?? (await firstThreadId(session));
  await session.customRequest("continue", { threadId });
  return { continued: true, threadId };
}

export async function debugPause(opts: { threadId?: number } = {}): Promise<{ paused: boolean; threadId: number }> {
  const session = await activeSession();
  const threadId = opts.threadId ?? (await firstThreadId(session));
  await session.customRequest("pause", { threadId });
  return { paused: true, threadId };
}

/** 清空断点（给 file 时只清该文件的）。断点是累积的：多次 set_breakpoints 不会互相覆盖。 */
export async function clearBreakpoints(file?: string): Promise<{ removed: number }> {
  const all = vscode.debug.breakpoints;
  const targetPath = file ? vscode.Uri.file(file).fsPath.toLowerCase() : "";
  const targets = file
    ? all.filter(
        (bp): bp is vscode.SourceBreakpoint =>
          bp instanceof vscode.SourceBreakpoint && bp.location.uri.fsPath.toLowerCase() === targetPath,
      )
    : all;
  if (targets.length) {
    vscode.debug.removeBreakpoints(targets);
  }
  return { removed: targets.length };
}

export interface DebugThread {
  id: number;
  name: string;
}

async function activeSession(): Promise<vscode.DebugSession> {
  const session = vscode.debug.activeDebugSession;
  if (!session) {
    throw new Error("没有活动调试会话：先 debug_start 让程序停在断点上，才有栈和变量可读");
  }
  return session;
}

/** 调试器报告的线程（DAP `threads` 请求）。 */
export async function debugThreads(): Promise<{ threads: DebugThread[] }> {
  const session = await activeSession();
  const result = await session.customRequest("threads");
  return { threads: (result?.threads ?? []) as DebugThread[] };
}

/** 当前栈帧（DAP `stackTrace`）；不给 threadId 时取第一个线程。 */
export async function debugStack(opts: { threadId?: number; levels?: number } = {}): Promise<{
  threadId: number;
  frames: Array<{ id: number; name: string; file?: string; line?: number; column?: number }>;
  totalFrames?: number;
}> {
  const session = await activeSession();
  let threadId = opts.threadId;
  if (threadId === undefined) {
    const threads = await session.customRequest("threads");
    const first = threads?.threads?.[0]?.id;
    if (first === undefined) throw new Error("调试器没有报告任何线程：程序可能还没停下来");
    threadId = first as number;
  }
  const result = await session.customRequest("stackTrace", {
    threadId,
    startFrame: 0,
    levels: Math.max(1, Math.min(opts.levels ?? 20, 200)),
  });
  const frames = (result?.stackFrames ?? []).map((frame: Record<string, unknown>) => ({
    id: frame.id as number,
    name: frame.name as string,
    file: (frame.source as { path?: string } | undefined)?.path,
    line: frame.line as number | undefined,
    column: frame.column as number | undefined,
  }));
  return { threadId, frames, totalFrames: result?.totalFrames as number | undefined };
}

/** 取第一个线程的第一个帧 id。evaluate/scopes 都需要它 —— 缺 frameId 时 DAP 会在全局求值，局部变量全部不可见。 */
async function firstFrameId(session: vscode.DebugSession, threadId?: number): Promise<number> {
  let tid = threadId;
  if (tid === undefined) {
    const threads = await session.customRequest("threads");
    tid = threads?.threads?.[0]?.id as number | undefined;
    if (tid === undefined) throw new Error("调试器没有报告任何线程：程序可能还没停下来（先 debug_start + set_breakpoints）");
  }
  const st = await session.customRequest("stackTrace", { threadId: tid, startFrame: 0, levels: 1 });
  const id = st?.stackFrames?.[0]?.id as number | undefined;
  if (id === undefined) throw new Error("当前线程没有堆栈帧：程序可能已经跑完，或还没停在断点上");
  return id;
}

/** 在指定帧上求值（DAP `evaluate`），用来读变量、调用纯函数、确认运行时真实值。 */
export async function debugEvaluate(opts: {
  expression: string;
  frameId?: number;
  threadId?: number;
  context?: string;
}): Promise<{ result: string; type?: string; variablesReference?: number; frameId: number }> {
  const session = await activeSession();
  const frameId = opts.frameId ?? (await firstFrameId(session, opts.threadId));
  const result = await session.customRequest("evaluate", {
    expression: opts.expression,
    frameId,
    context: opts.context ?? "watch",
  });
  return {
    result: String(result?.result ?? ""),
    type: result?.type as string | undefined,
    variablesReference: result?.variablesReference as number | undefined,
    frameId,
  };
}

export interface DebugVariable {
  name: string;
  value: string;
  type?: string;
  variablesReference: number;
}

/** 当前帧的可见作用域（DAP `scopes`）；每个作用域带一个 variablesReference 供 debug_variables 展开。 */
export async function debugScopes(opts: { frameId: number }): Promise<{
  scopes: Array<{ name: string; variablesReference: number; expensive: boolean }>;
}> {
  const session = await activeSession();
  const result = await session.customRequest("scopes", { frameId: opts.frameId });
  return {
    scopes: (result?.scopes ?? []).map((scope: Record<string, unknown>) => ({
      name: scope.name as string,
      variablesReference: scope.variablesReference as number,
      expensive: Boolean(scope.expensive),
    })),
  };
}

/** 展开一个变量容器（DAP `variables`）。variablesReference=0 表示没有子项。 */
export async function debugVariables(opts: { variablesReference: number; depth?: number }): Promise<{
  variables: DebugVariable[];
}> {
  const session = await activeSession();
  if (!opts.variablesReference) {
    return { variables: [] };
  }
  const result = await session.customRequest("variables", { variablesReference: opts.variablesReference });
  const mapped = (result?.variables ?? []).map((item: Record<string, unknown>) => ({
    name: item.name as string,
    value: String(item.value ?? ""),
    type: item.type as string | undefined,
    variablesReference: (item.variablesReference as number) ?? 0,
  }));
  const limit = Math.max(1, Math.min(opts.depth ?? 200, 500));
  return { variables: mapped.slice(0, limit) };
}
