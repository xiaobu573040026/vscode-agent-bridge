import * as path from "path";
import * as vscode from "vscode";
import { requestFolder } from "../core/request-scope";

export class PathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathError";
  }
}

export function config() {
  return vscode.workspace.getConfiguration("vsab");
}

export function workspaceOnly(): boolean {
  return config().get<boolean>("security.workspaceOnly", true);
}

export function activeFolder(): vscode.WorkspaceFolder | undefined {
  // A request that arrived over a specific root's pipe owns that root. Without
  // this, every service silently used the focused editor's folder, so a client
  // wired to root B wrote into root A.
  const bound = requestFolder.getStore();
  if (bound) return bound;
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (folder) return folder;
  }
  return vscode.workspace.workspaceFolders?.[0];
}

export function folderRoot(folder?: vscode.WorkspaceFolder): string | undefined {
  return (folder ?? activeFolder())?.uri.fsPath;
}

/** Resolve a user-supplied path (absolute or workspace-relative) to a file Uri. */
export function resolveFileUri(input: string, folder?: vscode.WorkspaceFolder): vscode.Uri {
  const base = folder ?? activeFolder();
  if (!input || typeof input !== "string") throw new PathError("path is required");

  let fsPath: string;
  if (path.isAbsolute(input)) {
    fsPath = path.normalize(input);
  } else {
    if (!base) throw new PathError("no workspace folder is open; pass an absolute path");
    fsPath = path.resolve(base.uri.fsPath, input);
  }

  if (workspaceOnly()) {
    if (!base) throw new PathError("workspaceOnly is on but no workspace folder is open");
    const root = path.resolve(base.uri.fsPath);
    const rel = path.relative(root, fsPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new PathError("path escapes the workspace: " + input + " (root: " + root + "). Disable vsab.security.workspaceOnly to allow this.");
    }
  }
  return vscode.Uri.file(fsPath);
}

export function relPath(uri: vscode.Uri, folder?: vscode.WorkspaceFolder): string {
  const base = folder ?? vscode.workspace.getWorkspaceFolder(uri) ?? activeFolder();
  if (!base) return uri.fsPath;
  const rel = path.relative(base.uri.fsPath, uri.fsPath);
  return rel && !rel.startsWith("..") ? rel.split(path.sep).join("/") : uri.fsPath;
}

export async function openDocument(uri: vscode.Uri): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument(uri);
}

/** 1-based line and character to a Position (0-based internally). */
export function toPosition(doc: vscode.TextDocument, line: number, character: number): vscode.Position {
  const zeroLine = Math.max(0, Math.min(doc.lineCount - 1, (line || 1) - 1));
  const textLine = doc.lineAt(zeroLine).text;
  const zeroChar = Math.max(0, Math.min(textLine.length, (character || 1) - 1));
  return new vscode.Position(zeroLine, zeroChar);
}

export function describeLocation(loc: vscode.Location, folder?: vscode.WorkspaceFolder): string {
  const line = loc.range.start.line + 1;
  const col = loc.range.start.character + 1;
  return relPath(loc.uri, folder) + ":" + line + ":" + col;
}

export async function readLinePreview(uri: vscode.Uri, line: number, contextLines = 0): Promise<string> {
  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    const from = Math.max(0, line - 1 - contextLines);
    const to = Math.min(doc.lineCount - 1, line - 1 + contextLines);
    const out: string[] = [];
    for (let i = from; i <= to; i++) out.push(doc.lineAt(i).text.trim());
    return out.join(" / ").slice(0, 300);
  } catch {
    return "";
  }
}
