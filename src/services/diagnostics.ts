import { execFile } from "child_process";
import * as path from "path";
import * as vscode from "vscode";
import { activeFolder, resolveFileUri, relPath } from "./workspace";

export type SeverityName = "error" | "warning" | "information" | "hint";

const SEVERITY_LABEL: Record<number, SeverityName> = {
  0: "error",
  1: "warning",
  2: "information",
  3: "hint",
};

export interface DiagnosticItem {
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: SeverityName;
  message: string;
  source?: string;
  code?: string;
}

export interface DiagnosticsResult {
  items: DiagnosticItem[];
  filesChecked: number;
  totalFound: number;
  truncated: boolean;
  note?: string;
}

function git(root: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", ["-c", "core.quotePath=false", ...args], { cwd: root, timeout: 8000, windowsHide: true }, (err, stdout) => {
      resolve(err ? "" : stdout);
    });
  });
}

/** Files reported by git as modified/added/untracked, resolved to absolute paths. */
export async function changedFiles(root: string): Promise<string[]> {
  const out = await git(root, ["status", "--porcelain", "--untracked-files=all"]);
  if (!out) return [];
  const files: string[] = [];
  for (const raw of out.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    let p = raw.slice(3).trim();
    const arrow = p.indexOf(" -> ");
    if (arrow >= 0) p = p.slice(arrow + 4);
    p = p.replace(/^"|"$/g, "");
    files.push(path.resolve(root, p));
  }
  return files;
}

/**
 * VS Code only computes diagnostics for documents a language service has opened.
 * Asking about a file nobody opened returned an empty list, which an agent reads
 * as "this file is clean" - a false negative rather than a missing feature.
 */
async function diagnoseUnopened(uri: vscode.Uri): Promise<readonly vscode.Diagnostic[]> {
  const open = vscode.workspace.textDocuments.some((d) => d.uri.toString() === uri.toString());
  if (open) return [];
  let sub: vscode.Disposable | undefined;
  const settled = new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), 1000);
    sub = vscode.languages.onDidChangeDiagnostics((e: vscode.DiagnosticChangeEvent) => {
      if (e.uris.some((u) => u.toString() === uri.toString())) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  try {
    await vscode.workspace.openTextDocument(uri);
    await settled;
  } catch {
    return [];
  } finally {
    sub?.dispose();
  }
  return vscode.languages.getDiagnostics(uri);
}

export async function collectDiagnostics(opts: {
  filePaths?: string[];
  severities?: SeverityName[];
  changedOnly?: boolean;
  maxResults?: number;
  includeUntitled?: boolean;
  /** Keep only these diagnostic codes (e.g. ["2322", "TS6133"]). */
  codes?: string[];
  /** Keep only diagnostics whose message contains this text (case-insensitive). */
  query?: string;
}): Promise<DiagnosticsResult> {
  const folder = activeFolder();
  const wanted = new Set(opts.severities && opts.severities.length ? opts.severities : ["error", "warning", "information", "hint"]);
  const max = Math.max(1, Math.min(2000, opts.maxResults ?? 300));
  const codeFilter = new Set(opts.codes ?? []);
  const queryFilter = (opts.query ?? "").trim().toLowerCase();

  let targetUris: vscode.Uri[] | undefined;
  let note: string | undefined;

  if (opts.filePaths && opts.filePaths.length) {
    targetUris = opts.filePaths.map((p) => resolveFileUri(p, folder));
  } else if (opts.changedOnly) {
    const root = folder?.uri.fsPath;
    if (!root) throw new Error("changedOnly requires an open workspace folder");
    const files = await changedFiles(root);
    targetUris = files.map((f) => vscode.Uri.file(f));
    note = files.length
      ? "scanned " + files.length + " git-changed file(s)"
      : "git reports no changed files; nothing to scan";
  }

  const items: DiagnosticItem[] = [];
  let totalFound = 0;
  let filesChecked = 0;

  const push = (uri: vscode.Uri, list: readonly vscode.Diagnostic[]) => {
    for (const d of list) {
      const sev = SEVERITY_LABEL[d.severity] ?? "information";
      if (!wanted.has(sev)) continue;
      const code =
        d.code === undefined
          ? undefined
          : typeof d.code === "object"
            ? String(d.code.value)
            : String(d.code);
      if (codeFilter.size && (code === undefined || !codeFilter.has(code))) continue;
      if (queryFilter && !d.message.toLowerCase().includes(queryFilter)) continue;
      totalFound += 1;
      if (items.length >= max) continue;
      items.push({
        file: relPath(uri, folder),
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        endLine: d.range.end.line + 1,
        endColumn: d.range.end.character + 1,
        severity: sev,
        message: d.message,
        source: d.source,
        code,
      });
    }
  };

  if (targetUris) {
    for (const uri of targetUris) {
      // filesChecked counts files inspected, not files that happened to have
      // diagnostics; the old version under-reported clean files.
      filesChecked += 1;
      let list: readonly vscode.Diagnostic[] = vscode.languages.getDiagnostics(uri);
      if (!list.length) list = await diagnoseUnopened(uri);
      push(uri, list);
    }
  } else {
    for (const [uri, list] of vscode.languages.getDiagnostics()) {
      if (uri.scheme === "untitled" && !opts.includeUntitled) continue;
      if (folder && vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath !== folder.uri.fsPath) continue;
      filesChecked += 1;
      push(uri, list);
    }
  }

  return { items, filesChecked, totalFound, truncated: totalFound > items.length, note };
}

export function formatDiagnostics(result: DiagnosticsResult): string {
  if (!result.items.length) {
    return "No diagnostics" + (result.note ? " (" + result.note + ")" : "") + ".";
  }
  const head =
    result.items.length + " diagnostic(s)" + (result.truncated ? " (truncated from " + result.totalFound + ")" : "") +
    (result.note ? " - " + result.note : "");
  const lines = result.items.map(
    (d) => d.file + ":" + d.line + ":" + d.column + " [" + d.severity + "] " + d.message + (d.source ? " (" + d.source + (d.code ? " " + d.code : "") + ")" : ""),
  );
  return head + "\n" + lines.join("\n");
}
