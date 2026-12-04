import * as vscode from "vscode";
import { relPath, resolveFileUri, toPosition } from "./workspace";

export async function openFiles(opts: {
  files: Array<{ file: string; line?: number; character?: number }>;
  preview?: boolean;
  focus?: boolean;
}): Promise<{ opened: string[] }> {
  const opened: string[] = [];
  for (const item of opts.files) {
    const uri = resolveFileUri(item.file);
    const doc = await vscode.workspace.openTextDocument(uri);
    const pos = toPosition(doc, item.line ?? 1, item.character ?? 1);
    const editor = await vscode.window.showTextDocument(doc, {
      preview: opts.preview ?? false,
      preserveFocus: !(opts.focus ?? true),
      selection: new vscode.Selection(pos, pos),
    });
    opened.push(relPath(editor.document.uri));
  }
  return { opened };
}

export async function focusEditor(opts: { file?: string; line?: number; character?: number; reveal?: boolean }): Promise<{ file: string }> {
  const editor = vscode.window.activeTextEditor;
  if (!editor && !opts.file) throw new Error("no active editor and no file given");
  if (opts.file) {
    return (await openFiles({ files: [{ file: opts.file, line: opts.line, character: opts.character }], focus: true })).opened.length
      ? { file: opts.file }
      : { file: opts.file };
  }
  const doc = editor!.document;
  const pos = toPosition(doc, opts.line ?? doc.lineAt(editor!.selection.active.line).range.start.line + 1, opts.character ?? 1);
  editor!.selection = new vscode.Selection(pos, pos);
  if (opts.reveal !== false) editor!.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  return { file: relPath(doc.uri) };
}

export async function previewUrl(url: string): Promise<{ shown: boolean; how: string }> {
  const ok = await vscode.env.openExternal(vscode.Uri.parse(url));
  return { shown: !!ok, how: "external browser" };
}
