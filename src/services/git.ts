import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { relPath, resolveFileUri } from "./workspace";

const run = promisify(execFile);

const MAX_BUFFER = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15000;

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...args], {
      windowsHide: true,
      maxBuffer: MAX_BUFFER,
      timeout: GIT_TIMEOUT_MS,
    });
    return stdout;
  } catch (error) {
    const detail = error as { stderr?: string; message?: string; code?: number | string };
    const reason = (detail.stderr || detail.message || String(error)).trim();
    throw new Error("git " + args.join(" ") + " 失败：" + reason.slice(0, 400));
  }
}

/**
 * Resolve the repository that contains `dir`.
 *
 * The built-in git extension only reports repositories it discovered, which for a
 * workspace root stops at depth 1 (git.repositoryScanMaxDepth default) — a repository at
 * projects/<name> is invisible to it, which made blame and conflict lookup fail with
 * "not in repository <other repo>". So ask git itself first and only fall back to the
 * extension.
 */
export async function repoRootOf(dir: string): Promise<string> {
  try {
    const top = (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
    if (top) return top;
  } catch {
    // Not a repository, or git is missing — try the extension below.
  }
  try {
    const api = (
      vscode.extensions.getExtension("vscode.git")?.exports as
        | { getAPI(version: 1): { repositories: Array<{ rootUri: vscode.Uri }> } }
        | undefined
    )?.getAPI(1);
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(dir));
    const hit = api?.repositories.find((repo) =>
      folder ? folder.uri.fsPath.startsWith(repo.rootUri.fsPath) : false,
    );
    if (hit) return hit.rootUri.fsPath;
  } catch {
    // The extension is optional.
  }
  return "";
}

export interface RepoRef {
  root: string;
}

export async function repoFor(file?: string): Promise<RepoRef> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) throw new Error("没有打开的工作区或文件夹，无法定位 git 仓库");
  const dir = file ? path.dirname(resolveFileUri(file).fsPath) : folder.uri.fsPath;
  const root = await repoRootOf(dir);
  if (!root) {
    throw new Error(
      relPath(vscode.Uri.file(dir)) + " 不在任何 git 仓库里（git rev-parse --show-toplevel 无输出）",
    );
  }
  return { root };
}

function relativeTo(root: string, file: vscode.Uri): string {
  return path.relative(root, file.fsPath).split(path.sep).join("/");
}

export interface DiffOptions {
  /** Workspace-relative path of one file; omit for the whole repository. */
  file?: string;
  /** Diff the index against HEAD instead of the working tree against the index. */
  staged?: boolean;
  maxChars?: number;
}

export interface DiffResult {
  repo: string;
  scope: string;
  staged: boolean;
  patch: string;
  lines: { added: number; removed: number };
  truncated: boolean;
  emptyReason?: string;
}

export interface DiffMultiResult {
  repos: DiffResult[];
  note?: string;
}

/**
 * 无 file 时扫候选仓库（和 get_changed_files 一样）：工作区根本身常常不是仓库，
 * 直接 repoFor() 会报「不在任何 git 仓库里」，而这个工具最需要工作的正是这种嵌套布局。
 */
export async function gitDiff(options: DiffOptions = {}): Promise<DiffResult | DiffMultiResult> {
  if (!options.file) {
    const roots = await candidateRepos();
    if (!roots.length) return { repos: [], note: "工作区里没有找到 git 仓库（扫描到深度 2）" };
    const repos: DiffResult[] = [];
    for (const root of roots) {
      const one = await diffIn(root, undefined, options);
      if (one.patch.trim()) repos.push(one);
    }
    return repos.length
      ? { repos }
      : { repos: [], note: "扫描 " + roots.length + " 个仓库，工作区没有未暂存差异" };
  }
  const repo = await repoFor(options.file);
  return diffIn(repo.root, resolveFileUri(options.file), options);
}

async function diffIn(root: string, target: vscode.Uri | undefined, options: DiffOptions): Promise<DiffResult> {
  const args = ["diff"];
  if (options.staged) args.push("--cached");
  args.push("--relative", "--no-color");
  if (target) args.push("--", relativeTo(root, target));

  const patch = (await git(root, args)).replace(/\r\n/g, "\n");
  const limit = Math.max(0, Math.min(options.maxChars ?? 20000, MAX_BUFFER));
  const added = (patch.match(/^\+(?!\+\+)/gm) ?? []).length;
  const removed = (patch.match(/^-(?!--)/gm) ?? []).length;
  const result: DiffResult = {
    repo: relPath(vscode.Uri.file(root)),
    scope: target ? relativeTo(root, target) : ".",
    staged: options.staged === true,
    patch: patch.length > limit ? patch.slice(0, limit) : patch,
    lines: { added, removed },
    truncated: patch.length > limit,
  };
  if (!patch.trim()) {
    result.emptyReason = options.staged
      ? "索引相对 HEAD 没有差异（改动可能都在工作区里，去掉 staged 再看）"
      : "工作区没有未暂存的差异（改动可能已 staged，或文件未跟踪 —— git diff 不显示未跟踪文件）";
  }
  return result;
}

export interface BlameOptions {
  file: string;
  startLine?: number;
  endLine?: number;
  maxLines?: number;
}

export interface BlameLine {
  line: number;
  sha: string;
  author: string;
  time: string;
  summary: string;
}

export interface BlameResult {
  repo: string;
  file: string;
  lines: BlameLine[];
  total: number;
  truncated: boolean;
}

export async function gitBlame(options: BlameOptions): Promise<BlameResult> {
  const repo = await repoFor(options.file);
  const target = resolveFileUri(options.file);
  const rel = relativeTo(repo.root, target);

  // A range needs real line numbers; default to the first 40 lines of a whole-file blame.
  let from = options.startLine ?? 1;
  let to = options.endLine ?? options.startLine ?? 40;
  if (options.startLine === undefined && options.endLine === undefined) {
    from = 1;
    to = options.maxLines ?? 40;
  }
  if (to < from) throw new Error("endLine 不能小于 startLine");

  let porcelain: string;
  try {
    porcelain = await git(repo.root, ["blame", "--line-porcelain", "-L", from + "," + to, "--", rel]);
  } catch (error) {
    // A brand-new untracked file cannot be blamed.
    throw new Error(
      (error as Error).message + "（未跟踪的新文件无法 blame）",
    );
  }

  const lines: BlameLine[] = [];
  let pending: { sha: string; author: string; time: string; summary: string; line?: number } | undefined;
  for (const line of porcelain.split("\n")) {
    const row = line.replace(/\r$/, "");
    const header = /^([0-9a-f]{40}) (\d+) (\d+)(?: (\d+))?$/.exec(row);
    if (header) {
      pending = { sha: header[1], author: "", time: "", summary: "", line: Number(header[3]) };
      continue;
    }
    if (!pending) continue;
    if (row.startsWith("author ")) pending.author = row.slice(7);
    else if (row.startsWith("author-time ")) {
      const seconds = Number(row.slice(12));
      pending.time = Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString().slice(0, 10) : "";
    } else if (row.startsWith("summary ")) pending.summary = row.slice(8);
    else if (row.startsWith("\t")) {
      lines.push({
        line: pending.line ?? lines.length + 1,
        sha: pending.sha.slice(0, 8),
        author: pending.author,
        time: pending.time,
        summary: pending.summary,
      });
      pending = undefined;
    }
  }

  return {
    repo: relPath(vscode.Uri.file(repo.root)),
    file: rel,
    lines,
    total: lines.length,
    truncated: lines.length >= to - from + 1,
  };
}

/**
 * Repositories nested inside the workspace folders (depth ≤ 2).
 *
 * The git extension only discovers depth 1, so a workspace whose projects live in
 * <root>/projects/<name> hides them. Walking the folders ourselves costs a few
 * readDirectory calls and reports every repository regardless of depth.
 */
export async function candidateRepos(maxDepth = 2): Promise<string[]> {
  const roots: string[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const queue: Array<{ dir: vscode.Uri; depth: number }> = [{ dir: folder.uri, depth: 0 }];
    while (queue.length) {
      const next = queue.shift();
      if (!next) break;
      let entries: Array<[string, vscode.FileType]>;
      try {
        entries = await vscode.workspace.fs.readDirectory(next.dir);
      } catch {
        continue;
      }
      if (entries.some(([name]) => name === ".git")) roots.push(next.dir.fsPath);
      if (next.depth >= maxDepth) continue;
      for (const [name, type] of entries) {
        if (type !== vscode.FileType.Directory) continue;
        if (name.startsWith(".") || name === "node_modules") continue;
        queue.push({ dir: vscode.Uri.joinPath(next.dir, name), depth: next.depth + 1 });
      }
    }
  }
  return roots;
}

export interface RepoConflicts {
  repo: string;
  total: number;
  files: string[];
  error?: string;
}

export interface ConflictResult {
  repos: RepoConflicts[];
  total: number;
  note?: string;
}

export async function gitConflicts(): Promise<ConflictResult> {
  const roots = await candidateRepos();
  const repos: RepoConflicts[] = [];
  for (const root of roots) {
    const label = relPath(vscode.Uri.file(root));
    try {
      const raw = await git(root, ["diff", "--name-only", "--diff-filter=U", "--relative"]);
      const files = raw
        .split("\n")
        .map((row) => row.trim())
        .filter(Boolean);
      repos.push({ repo: label, total: files.length, files });
    } catch (error) {
      repos.push({ repo: label, total: 0, files: [], error: (error as Error).message });
    }
  }
  const total = repos.reduce((sum, item) => sum + item.total, 0);
  const result: ConflictResult = { repos, total };
  if (!roots.length) result.note = "工作区里没有找到 git 仓库（扫描到深度 2）";
  else if (!total) result.note = "扫描 " + repos.length + " 个仓库，没有未解决的合并冲突";
  return result;
}

export interface StatusEntry {
  path: string;
  index: string;
  worktree: string;
  kind: "untracked" | "conflicted" | "renamed" | "deleted" | "staged" | "modified";
}

export interface StatusResult {
  repo: string;
  root: string;
  /** 当前分支名；分离 HEAD 或读取失败时缺省。 */
  branch?: string;
  total: number;
  counts: Record<string, number>;
  entries: StatusEntry[];
  truncated: boolean;
}

export interface StatusMultiResult {
  repos: StatusResult[];
  note?: string;
}

function classifyStatus(index: string, worktree: string): StatusEntry["kind"] {
  // porcelain v1 的两列：index = 暂存区状态，worktree = 工作区状态
  const pair = index + worktree;
  if (pair === "??") return "untracked";
  if (index === "U" || worktree === "U" || pair === "AA" || pair === "DD") return "conflicted";
  if (index === "R" || worktree === "R" || index === "C" || worktree === "C") return "renamed";
  if (index === "D" || worktree === "D") return "deleted";
  if (index !== " " && index !== "?") return "staged";
  return "modified";
}

async function readStatus(root: string, limit: number): Promise<StatusResult> {
  const raw = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  const parts = raw.split("\0").filter((part) => part.length > 0);
  const all: StatusEntry[] = [];
  for (let cursor = 0; cursor < parts.length; cursor += 1) {
    const part = parts[cursor];
    if (part.length < 4) continue;
    const index = part[0];
    const worktree = part[1];
    const rel = part.slice(3).split(path.sep).join("/");
    all.push({ path: rel, index, worktree, kind: classifyStatus(index, worktree) });
    // -z puts a rename/copy source path in the following field; skip it or it reads as a path
    if (index === "R" || index === "C" || worktree === "R" || worktree === "C") cursor += 1;
  }
  const counts: Record<string, number> = {};
  for (const entry of all) counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
  let branch: string | undefined;
  try {
    branch = (await git(root, ["branch", "--show-current"])).trim() || undefined;
  } catch {
    branch = undefined;
  }
  return {
    repo: relPath(vscode.Uri.file(root)),
    root,
    branch,
    total: all.length,
    counts,
    entries: all.slice(0, limit),
    truncated: all.length > limit,
  };
}

/**
 * Working-tree status grouped by repository.
 *
 * The workspace root is frequently not itself a repository (a folder holding several
 * checkouts), so without an explicit `repo` this scans candidate repositories instead of
 * failing the way `git rev-parse --show-toplevel` does.
 */
export async function gitStatus(options: { maxEntries?: number; repo?: string } = {}): Promise<StatusMultiResult> {
  const limit = Math.max(1, Math.min(options.maxEntries ?? 200, 2000));
  const roots = options.repo ? [resolveFileUri(options.repo).fsPath] : await candidateRepos();
  if (!roots.length) return { repos: [], note: "工作区里没有找到 git 仓库（扫描到深度 2）" };

  const results: StatusResult[] = [];
  for (const root of roots) {
    try {
      results.push(await readStatus(root, limit));
    } catch {
      // unreadable or vanished repository: skip it instead of failing the whole listing
    }
  }
  const changed = results.filter((entry) => entry.total > 0);
  if (!changed.length) {
    return { repos: results, note: "扫描 " + results.length + " 个仓库，工作区全部干净" };
  }
  return { repos: changed };
}


export interface StageResult {
  root: string;
  action: "stage" | "unstage";
  paths: string[];
  total: number;
  counts: Record<string, number>;
  entries: StatusEntry[];
  truncated: boolean;
  note?: string;
}

/**
 * Stage or unstage paths in one repository.
 *
 * Separate from `get_changed_files` on purpose: that reads, this mutates the index, so it
 * is registered as dangerous and goes through approval.
 */
export async function gitStage(options: {
  repo?: string;
  paths?: string[];
  unstage?: boolean;
  maxEntries?: number;
} = {}): Promise<StageResult> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const dir = options.repo ? resolveFileUri(options.repo).fsPath : folder?.uri.fsPath;
  if (!dir) throw new Error("没有打开的工作区，无法定位 git 仓库");
  const root = await repoRootOf(dir);
  if (!root) throw new Error("不在任何 git 仓库里：" + dir);

  const paths = (options.paths ?? []).map((entry) => String(entry).trim()).filter((entry) => entry.length > 0);
  const action: StageResult["action"] = options.unstage ? "unstage" : "stage";

  if (action === "stage") {
    await git(root, paths.length ? ["add", "--", ...paths] : ["add", "-A"]);
  } else {
    await git(root, paths.length ? ["reset", "-q", "HEAD", "--", ...paths] : ["reset", "-q", "HEAD"]);
  }

  const limit = Math.max(1, Math.min(options.maxEntries ?? 200, 2000));
  const status = await readStatus(root, limit);
  const result: StageResult = {
    root,
    action,
    paths,
    total: status.total,
    counts: status.counts,
    entries: status.entries,
    truncated: status.truncated,
  };
  if (!paths.length) {
    result.note = "没给 paths，按整仓库执行（stage 用 add -A，unstage 用 reset HEAD）";
  }
  return result;
}
