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
    if (!Number.isInteger(spec.startLine) || spec.startLine < 1) {
      throw new Error("startLine must be a positive integer for " + spec.file);
    }
    const from = spec.startLine - 1;
    if (from > lines.length) {
      throw new Error("startLine " + spec.startLine + " is past the end of " + spec.file + " (" + lines.length + " lines)");
    }
    if (spec.endLine !== undefined && spec.endLine < spec.startLine) {
      throw new Error("endLine " + spec.endLine + " is before startLine " + spec.startLine + " in " + spec.file);
    }
    const to = Math.min(lines.length, spec.endLine ?? spec.startLine);
    const replacement = (spec.newText ?? "").split(/\r?\n/);
    lines.splice(from, to - from, ...replacement);
    // Join with the EOL the file already used: joining with "\n" rewrote a CRLF
    // file end to end, so a one-line edit showed up as a whole-file diff and
    // changed the meaning of .bat/.ps1 scripts.
    return lines.join(text.includes("\r\n") ? "\r\n" : "\n");
  }
  throw new Error("edit spec for " + spec.file + " needs newContent, oldText or startLine");
}

export interface PreparedEdit {
  uri: vscode.Uri;
  label: string;
  before: string;
  after: string;
  /** Document version the patch was computed from, used to detect edits made during review. */
  version: number;
}

export async function prepareEdits(specs: EditSpec[]): Promise<PreparedEdit[]> {
  // Several specs may target the same file. Each one must build on the result of
  // the previous one; applying them all to the original text made every spec but
  // the last silently overwrite the others.
  const order: string[] = [];
  const state = new Map<string, { uri: vscode.Uri; original: string; current: string; version: number }>();
  for (const spec of specs) {
    const uri = resolveFileUri(spec.file);
    const key = uri.fsPath;
    let entry = state.get(key);
    if (!entry) {
      const doc = await openDocument(uri);
      const text = doc.getText();
      entry = { uri, original: text, current: text, version: doc.version };
      state.set(key, entry);
      order.push(key);
    }
    entry.current = applySpec(entry.current, spec);
  }
  const prepared: PreparedEdit[] = [];
  for (const key of order) {
    const entry = state.get(key) as { uri: vscode.Uri; original: string; current: string; version: number };
    if (entry.original === entry.current) continue;
    prepared.push({ uri: entry.uri, label: relPath(entry.uri), before: entry.original, after: entry.current, version: entry.version });
  }
  return prepared;
}

/** Files whose document changed after the patch was computed (user edited during review). */
export function staleEdits(prepared: PreparedEdit[]): string[] {
  const stale: string[] = [];
  for (const item of prepared) {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === item.uri.fsPath);
    if (doc && doc.version !== item.version) stale.push(item.label);
  }
  return stale;
}

/**
 * Files whose on-disk content no longer matches the snapshot the patch was built
 * from. staleEdits() only sees documents VS Code currently has open, so a closed
 * file edited during review used to be overwritten without warning.
 */
export async function diskDrift(prepared: PreparedEdit[]): Promise<string[]> {
  const drift: string[] = [];
  for (const item of prepared) {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === item.uri.fsPath);
    if (doc && doc.isDirty) {
      // Unsaved buffer is the source of truth for what the patch replaced.
      if (doc.getText() !== item.before) drift.push(item.label);
      continue;
    }
    try {
      const bytes = await vscode.workspace.fs.readFile(item.uri);
      if (Buffer.from(bytes).toString("utf8") !== item.before) drift.push(item.label);
    } catch {
      // The patch was built from an existing file, so a read failure is a change.
      drift.push(item.label);
    }
  }
  return drift;
}

/** Per-file disk identity seen at the last read, so an external write is visible next time. */
const diskStamps = new Map<string, { mtime: number; size: number }>();

/**
 * True when the file on disk changed since the previous read and the open buffer
 * no longer matches it. VS Code keeps the old buffer after an external write and
 * still reports isDirty=false, so a caller that trusts the buffer patches text
 * that no longer exists and silently discards the external change.
 */
export async function diskChangedOutside(uri: vscode.Uri, doc: vscode.TextDocument): Promise<boolean> {
  const key = uri.fsPath;
  let stat: vscode.FileStat;
  try {
    stat = await vscode.workspace.fs.stat(uri);
  } catch {
    return false;
  }
  const now = { mtime: stat.mtime, size: stat.size };
  const prev = diskStamps.get(key);
  diskStamps.set(key, now);
  if (!prev || (prev.mtime === now.mtime && prev.size === now.size)) return false;
  if (doc.isDirty) return false;
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString("utf8") !== doc.getText();
  } catch {
    return true;
  }
}

export interface RevertResult {
  reverted: boolean;
  file: string;
  dirtyBefore: boolean;
  dirtyAfter?: boolean;
  reason?: string;
}

/** Drop the editor buffer and reload from disk. */
export async function revertFile(file: string, force = false): Promise<RevertResult> {
  const uri = resolveFileUri(file);
  const label = relPath(uri);
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
  if (!doc) {
    return { reverted: false, file: label, dirtyBefore: false, reason: "文件没在编辑器里打开，read_file_range 读到的就是磁盘内容，无需重载" };
  }
  const dirtyBefore = doc.isDirty;
  if (dirtyBefore && !force) {
    return { reverted: false, file: label, dirtyBefore, reason: "编辑器里还有未保存的改动，重载会丢弃它们；确认丢弃后传 force: true" };
  }
  await vscode.window.showTextDocument(doc, { preview: true });
  await vscode.commands.executeCommand("workbench.action.files.revert");
  return { reverted: true, file: label, dirtyBefore, dirtyAfter: doc.isDirty };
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
  // One diff and one confirmation per file. Showing only the first file and then
  // applying all of them meant the human approved writes they never saw.
  const deadline = Date.now() + timeoutMs;
  for (let i = 0; i < prepared.length; i++) {
    const remaining = Math.max(5000, deadline - Date.now());
    const decision = await reviewOne(prepared[i], i + 1, prepared.length, remaining);
    if (!decision.accepted) {
      const prefix = prepared.length > 1 ? prepared[i].label + ": " : "";
      return { accepted: false, reason: prefix + (decision.reason ?? "rejected by user") };
    }
  }
  return { accepted: true };
}

function findDiffTab(original: vscode.Uri): vscode.Tab | undefined {
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (input instanceof vscode.TabInputTextDiff && input.original.toString() === original.toString()) return tab;
    }
  }
  return undefined;
}

async function reviewOne(item: PreparedEdit, index: number, total: number, timeoutMs: number): Promise<DiffDecision> {
  const original = await vscode.workspace.openTextDocument(item.uri);
  const rightDoc = await vscode.workspace.openTextDocument({ content: item.after, language: original.languageId });
  const title = "智能体桥: " + item.label;
  await vscode.commands.executeCommand("vscode.diff", item.uri, rightDoc.uri, title, { preview: true });

  const summary = item.label + (total > 1 ? " (" + index + "/" + total + ")" : "");
  const pick = await Promise.race([
    vscode.window.showInformationMessage(
      "智能体桥 请求修改 " + summary + "（已打开 diff 预览）",
      { modal: false },
      "应用修改",
      "拒绝",
    ),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
  ]);

  // Close the diff WE opened, not whatever happens to be active: the human may
  // have switched to their own file while the confirmation was up.
  const diffTab = findDiffTab(item.uri);
  if (diffTab) await vscode.window.tabGroups.close(diffTab);
  else await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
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
  const before = editor.document.getText();
  // formatDocument is a built-in command; it usually returns undefined even when
  // it worked. Judge by the document text, not by the return value.
  const result = await vscode.commands.executeCommand<boolean | undefined>("editor.action.formatDocument");
  if (result === false) return { formatted: false, note: "no formatter answered for this document" };
  const changed = editor.document.getText() !== before;
  return {
    formatted: true,
    note: changed ? "formatted " + relPath(editor.document.uri) : "formatter made no changes to " + relPath(editor.document.uri),
  };
}

export function workspaceRootForDisplay(): string {
  return activeFolder()?.uri.fsPath ?? "";
}

export function joinPath(dir: string, name: string): string {
  return path.join(dir, name);
}
