import * as vscode from "vscode";
import { PathError, relPath, resolveFileUri } from "./workspace";

export interface CreateFileOptions {
  file: string;
  content?: string;
  overwrite?: boolean;
}

/**
 * A new file has to appear in the editor, not only on disk: an agent that writes
 * a module and leaves the buffer untouched cannot be followed by a human, and the
 * next diagnostic pass happily reports errors against the stale project state.
 */
export async function createFile(opts: CreateFileOptions): Promise<{
  file: string;
  created: boolean;
  overwritten: boolean;
  bytes: number;
  lines: number;
  opened: boolean;
}> {
  const input = (opts.file ?? "").trim();
  if (!input) throw new PathError("file is required");
  const uri = resolveFileUri(input);
  let existed = true;
  try {
    await vscode.workspace.fs.stat(uri);
  } catch {
    existed = false;
  }
  if (existed && !opts.overwrite) {
    throw new PathError(
      relPath(uri) + " 已存在。要整文件覆盖请传 overwrite: true；要改已有文件请用 apply_edit（有 diff 审阅，能撤销）。",
    );
  }
  const parent = vscode.Uri.joinPath(uri, "..");
  await vscode.workspace.fs.createDirectory(parent);
  const body = opts.content ?? "";
  await vscode.workspace.fs.writeFile(uri, Buffer.from(body, "utf8"));
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, { preview: false });
  return {
    file: relPath(uri),
    created: !existed,
    overwritten: existed,
    bytes: Buffer.byteLength(body, "utf8"),
    lines: doc.lineCount,
    opened: true,
  };
}

export interface RenameFileOptions {
  file: string;
  to: string;
  overwrite?: boolean;
}

/**
 * File rename keeps the editor in step: an open, dirty buffer would otherwise keep
 * writing to the old path and silently resurrect a file the agent just moved.
 * Import rewriting is LSP territory and is reported as not done, never faked.
 */
export async function renameFile(opts: RenameFileOptions): Promise<{
  from: string;
  to: string;
  overwritten: boolean;
  importsUpdated: false;
  note: string;
}> {
  const fromInput = (opts.file ?? "").trim();
  const toInput = (opts.to ?? "").trim();
  if (!fromInput || !toInput) throw new PathError("file and to are required");
  const from = resolveFileUri(fromInput);
  const to = resolveFileUri(toInput);
  let fromExists = true;
  try {
    await vscode.workspace.fs.stat(from);
  } catch {
    fromExists = false;
  }
  if (!fromExists) throw new PathError(relPath(from) + " 不存在。");
  let toExists = true;
  try {
    await vscode.workspace.fs.stat(to);
  } catch {
    toExists = false;
  }
  if (toExists && !opts.overwrite) throw new PathError(relPath(to) + " 已存在；要覆盖请传 overwrite: true。");
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.uri.toString() === from.toString() && doc.isDirty) {
      throw new PathError(
        relPath(from) + " 在编辑器里有未保存改动；先保存或 revert_file，否则重命名后旧缓冲会写回旧路径。",
      );
    }
  }
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(to, ".."));
  await vscode.workspace.fs.rename(from, to, { overwrite: !!opts.overwrite });
  return {
    from: relPath(from),
    to: relPath(to),
    overwritten: toExists,
    importsUpdated: false,
    note: "文件已重命名；import/引用未自动改写（需要 LSP 的 rename provider，按符号改请用 rename_symbol）。",
  };
}
