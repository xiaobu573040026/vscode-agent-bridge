import * as path from "path";
import * as vscode from "vscode";
import { activeFolder, openDocument, relPath, resolveFileUri } from "./workspace";

export interface EditSpec {
  file: string;
  /** Replace whole file content. */
  newContent?: string;
  /** Replace an exact literal (first occurrence). */
  oldText?: string;
  newText?: string;
  /** 1-based line range replacement (endLine inclusive). */
  startLine?: number;
  endLine?: number;
}

function applySpec(text: string, spec: EditSpec): string {
  if (spec.newContent !== undefined) return spec.newContent;
  if (spec.oldText !== undefined) {
    const idx = text.indexOf(spec.oldText);
    if (idx < 0) throw new Error("oldText not found in " + spec.file + " (first 80 chars: " + JSON.stringify(spec.oldText.slice(0, 80)) + ")");
    return text.slice(0, idx) + (spec.newText ?? "") + text.slice(idx + spec.oldText.length);
  }
  if (spec.startLine !== undefined) {
    const lines = text.split(/\r?\n/);
    const from = Math.max(0, spec.startLine - 1);
    const to = Math.min(lines.length, spec.endLine ?? spec.startLine);
    const replacement = (spec.newText ?? "").split(/\r?\n/);
    lines.splice(from, to - from, ...replacement);
    return lines.join("\n");
  }
  throw new Error("edit spec for " + spec.file + " needs newContent, oldText or startLine");
}

export interface PreparedEdit {
  uri: vscode.Uri;
  label: string;
  before: string;
  after: string;
}

export async function prepareEdits(specs: EditSpec[]): Promise<PreparedEdit[]> {
  const prepared: PreparedEdit[] = [];
  for (const spec of specs) {
    const uri = resolveFileUri(spec.file);
    const doc = await openDocument(uri);
    const before = doc.getText();
    const after = applySpec(before, spec);
    if (before === after) continue;
    prepared.push({ uri, label: relPath(uri), before, after });
  }
  return prepared;
}

/** Build a WorkspaceEdit that replaces whole files with the prepared content. */
export function buildWorkspaceEdit(prepared: PreparedEdit[]): vscode.WorkspaceEdit {
  const edit = new vscode.WorkspaceEdit();
  for (const item of prepared) {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === item.uri.fsPath);
    const endLine = doc ? doc.lineCount - 1 : item.before.split(/\r?\n/).length - 1;
    const endChar = doc ? doc.lineAt(endLine).text.length : 0;
    edit.replace(item.uri, new vscode.Range(0, 0, endLine, endChar), item.after);
  }
  return edit;
}

export interface DiffDecision {
  accepted: boolean;
  reason?: string;
}

/**
 * Show the proposed change as a VS Code diff and wait for a human decision.
 * The right-hand side is an untitled document so nothing is written before approval.
 */
export async function reviewEdit(prepared: PreparedEdit[], timeoutMs = 120000): Promise<DiffDecision> {
  if (!prepared.length) return { accepted: true, reason: "no changes" };

  const first = prepared[0];
  const rightDoc = await vscode.workspace.openTextDocument({
    content: first.after,
    language: (await vscode.workspace.openTextDocument(first.uri)).languageId,
  });
  const title = "Agent Bridge: " + prepared.map((p) => p.label).join(", ");
  await vscode.commands.executeCommand("vscode.diff", first.uri, rightDoc.uri, title, { preview: true });

  const summary = prepared.length === 1 ? first.label : prepared.length + " files";
  const pick = await Promise.race([
    vscode.window.showInformationMessage(
      "Agent Bridge 请求修改 " + summary + "（已打开 diff 预览）",
      { modal: false },
      "应用修改",
      "拒绝",
    ),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
  ]);

  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  if (pick === "应用修改") return { accepted: true };
  if (pick === undefined) return { accepted: false, reason: "timed out waiting for confirmation" };
  return { accepted: false, reason: "rejected by user" };
}

export async function formatDocument(file?: string): Promise<{ formatted: boolean; note: string }> {
  if (file) {
    const uri = resolveFileUri(file);
    await vscode.window.showTextDocument(uri, { preview: true });
  }
  const editor = vscode.window.activeTextEditor;
  if (!editor) return { formatted: false, note: "no active editor" };
  const ok = await vscode.commands.executeCommand<boolean>("editor.action.formatDocument");
  return { formatted: !!ok, note: ok ? "formatted " + relPath(editor.document.uri) : "format command returned false" };
}

export function workspaceRootForDisplay(): string {
  return activeFolder()?.uri.fsPath ?? "";
}

export function joinPath(dir: string, name: string): string {
  return path.join(dir, name);
}
