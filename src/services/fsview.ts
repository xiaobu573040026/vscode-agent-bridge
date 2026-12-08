import * as path from "path";
import * as vscode from "vscode";
import { PathError, folderRoot, relPath, resolveFileUri } from "./workspace";

/**
 * Filesystem-shaped perception: directory listing, glob search, text search,
 * file metadata and multi-file reads.
 *
 * Everything goes through `vscode.workspace.fs` / `findFiles` / `findTextInFiles`
 * rather than node's `fs`, so remote, virtual and multi-root workspaces behave
 * the same as the local disk, and `files.exclude` / `search.exclude` keep their
 * meaning. The tools that wrap these functions also carry a character budget:
 * a directory tree or a 100k-line file must never reach the model whole.
 */

/** Heavy directories skipped by `list_directory` unless explicitly allowed. */
export const HEAVY_DIRS = [
  ".git",
  "node_modules",
  "dist",
  "dist-test",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".turbo",
  "coverage",
  ".ops-ultra",
];

export interface DirEntryInfo {
  path: string;
  kind: "file" | "dir" | "link";
  size?: number;
  lines?: number;
  children?: number;
  note?: string;
}

export interface ListDirectoryOptions {
  dir?: string;
  depth?: number;
  maxEntries?: number;
  includeHeavy?: boolean;
}

export interface ListDirectoryResult {
  root: string;
  entries: DirEntryInfo[];
  truncated: boolean;
  note?: string;
}

function isHeavy(name: string): boolean {
  return HEAVY_DIRS.some((d) => d.toLowerCase() === name.toLowerCase());
}

async function statOrUndefined(uri: vscode.Uri): Promise<vscode.FileStat | undefined> {
  try {
    return await vscode.workspace.fs.stat(uri);
  } catch {
    return undefined;
  }
}

export async function listDirectory(opts: ListDirectoryOptions = {}): Promise<ListDirectoryResult> {
  const depth = Math.max(1, Math.min(6, opts.depth ?? 1));
  const maxEntries = Math.max(1, Math.min(4000, opts.maxEntries ?? 200));
  const rootUri = opts.dir ? resolveFileUri(opts.dir) : vscode.Uri.file(folderRoot() ?? "");
  if (!rootUri.fsPath) throw new PathError("no workspace folder is open; pass dir explicitly");

  const rootStat = await statOrUndefined(rootUri);
  if (!rootStat) throw new PathError("no such directory: " + (opts.dir ?? rootUri.fsPath));
  if (rootStat.type !== vscode.FileType.Directory) throw new PathError("not a directory: " + (opts.dir ?? rootUri.fsPath));

  const entries: DirEntryInfo[] = [];
  let truncated = false;

  const walk = async (uri: vscode.Uri, level: number): Promise<void> => {
    if (entries.length >= maxEntries) {
      truncated = true;
      return;
    }
    let children: [string, vscode.FileType][];
    try {
      children = await vscode.workspace.fs.readDirectory(uri);
    } catch (err) {
      entries.push({ path: relPath(uri) + "/", kind: "dir", note: "unreadable: " + (err as Error).message });
      return;
    }
    children.sort((a, b) => {
      const aDir = a[1] === vscode.FileType.Directory ? 0 : 1;
      const bDir = b[1] === vscode.FileType.Directory ? 0 : 1;
      return aDir - bDir || a[0].localeCompare(b[0]);
    });

    for (const [name, type] of children) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      const childUri = vscode.Uri.joinPath(uri, name);
      const isDir = type === vscode.FileType.Directory;
      if (isDir && isHeavy(name) && !opts.includeHeavy) continue;

      if (isDir) {
        entries.push({ path: relPath(childUri) + "/", kind: "dir" });
        if (level < depth) await walk(childUri, level + 1);
      } else if (type === vscode.FileType.SymbolicLink) {
        entries.push({ path: relPath(childUri), kind: "link" });
      } else {
        const st = await statOrUndefined(childUri);
        entries.push({ path: relPath(childUri), kind: "file", size: st?.size });
      }
    }
  };

  await walk(rootUri, 1);

  const result: ListDirectoryResult = { root: relPath(rootUri), entries, truncated };
  if (truncated) {
    result.note =
      "已截到 " +
      maxEntries +
      " 条。用 depth=1 或把 dir 指向子目录收窄，不要靠加大 maxEntries 硬拉整棵树。";
  }
  return result;
}

export interface FindFilesOptions {
  pattern?: string;
  dir?: string;
  maxResults?: number;
  includeHeavy?: boolean;
}

/**
 * `findFiles` with no explicit exclude still returns node_modules: VS Code's
 * default `files.exclude` does not cover it. A glob search whose first twelve
 * hits are dependency readmes is not a search, so heavy directories are excluded
 * unless the caller asks for them.
 */
export function heavyExclude(): string {
  return "**/{" + HEAVY_DIRS.join(",") + "}/**";
}

export async function findFiles(opts: FindFilesOptions = {}): Promise<{
  pattern: string;
  files: string[];
  truncated: boolean;
  excludedHeavy: boolean;
}> {
  const pattern = opts.pattern?.trim() || "**/*";
  const maxResults = Math.max(1, Math.min(2000, opts.maxResults ?? 200));
  const include: vscode.GlobPattern = opts.dir ? new vscode.RelativePattern(resolveFileUri(opts.dir), pattern) : pattern;
  const exclude = opts.includeHeavy ? undefined : heavyExclude();
  const found = await vscode.workspace.findFiles(include, exclude, maxResults + 1);
  const truncated = found.length > maxResults;
  const files = found.slice(0, maxResults).map((uri) => relPath(uri));
  return { pattern, files, truncated, excludedHeavy: !opts.includeHeavy };
}

export interface SearchTextOptions {
  query: string;
  isRegex?: boolean;
  caseSensitive?: boolean;
  include?: string;
  maxResults?: number;
  maxFiles?: number;
}

export interface SearchTextHit {
  file: string;
  line: number;
  column: number;
  preview: string;
}

/**
 * Text search built on stable APIs only: `findTextInFiles` is still a proposed
 * API and is unavailable to an ordinary extension, so this walks the files the
 * workspace already knows about (`findFiles` applies `files.exclude` and
 * `search.exclude`) and matches inside the VS Code document model. Remote and
 * virtual filesystems therefore search exactly like the local disk.
 */
export async function searchText(opts: SearchTextOptions): Promise<{
  query: string;
  hits: SearchTextHit[];
  truncated: boolean;
  filesScanned: number;
  filesSkipped: number;
  note?: string;
}> {
  const maxResults = Math.max(1, Math.min(500, opts.maxResults ?? 100));
  const maxFiles = Math.max(1, Math.min(5000, opts.maxFiles ?? 2000));
  const hits: SearchTextHit[] = [];
  let truncated = false;
  let filesSkipped = 0;

  const re = opts.isRegex ? new RegExp(opts.query, opts.caseSensitive ? "" : "i") : undefined;
  const needle = opts.caseSensitive ? opts.query : opts.query.toLowerCase();
  const include: vscode.GlobPattern = opts.include?.trim() || "**/*";
  const uris = await vscode.workspace.findFiles(include, undefined, maxFiles + 1);
  const filesScanned = Math.min(uris.length, maxFiles);

  for (const uri of uris.slice(0, maxFiles)) {
    if (hits.length >= maxResults) {
      truncated = true;
      break;
    }
    let doc: vscode.TextDocument;
    try {
      doc = await vscode.workspace.openTextDocument(uri);
    } catch {
      filesSkipped += 1;
      continue;
    }
    const text = doc.getText();
    if (text.length > 4_000_000) {
      filesSkipped += 1;
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let column = -1;
      if (re) {
        const m = re.exec(line);
        if (m) column = m.index;
      } else {
        const at = (opts.caseSensitive ? line : line.toLowerCase()).indexOf(needle);
        if (at >= 0) column = at;
      }
      if (column < 0) continue;
      hits.push({ file: relPath(uri), line: i + 1, column: column + 1, preview: line.trim().slice(0, 300) });
      if (hits.length >= maxResults) {
        truncated = true;
        break;
      }
    }
  }

  const out: { query: string; hits: SearchTextHit[]; truncated: boolean; filesScanned: number; filesSkipped: number; note?: string } = {
    query: opts.query,
    hits,
    truncated,
    filesScanned,
    filesSkipped,
  };
  if (truncated) out.note = "命中已达上限；用 include 收窄（例：src/**/*.ts）或提高 maxResults。";
  if (filesScanned >= maxFiles) out.note = (out.note ? out.note + " " : "") + "已扫描到 maxFiles 上限，可能还有未搜到的文件。";
  return out;
}

export interface FileInfo {
  file: string;
  exists: boolean;
  kind: "file" | "dir" | "other";
  size?: number;
  lines?: number;
  languageId?: string;
  dirty?: boolean;
  mtime?: string;
}

export async function fileInfo(file: string): Promise<FileInfo> {
  const uri = resolveFileUri(file);
  const st = await statOrUndefined(uri);
  if (!st) return { file: relPath(uri), exists: false, kind: "other" };

  const kind: FileInfo["kind"] =
    st.type === vscode.FileType.Directory ? "dir" : st.type === vscode.FileType.File ? "file" : "other";
  const out: FileInfo = {
    file: relPath(uri),
    exists: true,
    kind,
    size: st.size,
    mtime: new Date(st.mtime).toISOString(),
  };
  if (kind === "file") {
    const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    try {
      const doc = open ?? (await vscode.workspace.openTextDocument(uri));
      out.lines = doc.lineCount;
      out.languageId = doc.languageId;
      out.dirty = doc.isDirty;
    } catch {
      // Binary or too large for VS Code to open as text: metadata only.
    }
  }
  return out;
}

export interface ReadFileSpec {
  file: string;
  startLine?: number;
  endLine?: number;
  maxChars?: number;
}

export interface ReadFileResult {
  file: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  text: string;
  truncated: boolean;
}

export async function readFiles(
  files: ReadFileSpec[],
  maxTotalChars = 36000,
): Promise<{ files: ReadFileResult[]; totalChars: number; truncated: boolean; note?: string }> {
  if (!files.length) throw new PathError("files is empty");
  const results: ReadFileResult[] = [];
  let totalChars = 0;
  let truncated = false;

  for (const spec of files) {
    const uri = resolveFileUri(spec.file);
    let doc: vscode.TextDocument;
    try {
      doc = await vscode.workspace.openTextDocument(uri);
    } catch (err) {
      throw new PathError("cannot open as text: " + spec.file + " (" + (err as Error).message + ")");
    }
    const totalLines = doc.lineCount;
    const startLine = Math.max(1, Math.min(spec.startLine ?? 1, totalLines));
    const endLine = Math.max(startLine, Math.min(spec.endLine ?? totalLines, totalLines));

    const remaining = maxTotalChars - totalChars;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    let text = doc.getText(new vscode.Range(new vscode.Position(startLine - 1, 0), new vscode.Position(endLine, 0)));
    const perFileCap = Math.max(200, Math.min(spec.maxChars ?? remaining, remaining));
    let fileTruncated = false;
    if (text.length > perFileCap) {
      text = text.slice(0, perFileCap);
      fileTruncated = true;
      truncated = true;
    }
    totalChars += text.length;
    results.push({ file: relPath(uri), startLine, endLine, totalLines, text, truncated: fileTruncated });
  }

  const out: { files: ReadFileResult[]; totalChars: number; truncated: boolean; note?: string } = {
    files: results,
    totalChars,
    truncated,
  };
  if (truncated) {
    out.note =
      "已按字符预算截断（总上限 " + maxTotalChars + "）。用 startLine/endLine 或单文件调用继续读剩余部分，不要重读整文件。";
  }
  return out;
}
