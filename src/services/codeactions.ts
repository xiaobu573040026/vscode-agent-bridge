import * as vscode from "vscode";
import { PathError, relPath, resolveFileUri, toPosition } from "./workspace";

export interface CodeActionOptions {
  file: string;
  line?: number;
  character?: number;
  endLine?: number;
  endCharacter?: number;
  kind?: string;
  apply?: boolean;
  title?: string;
}

interface ActionSummary {
  title: string;
  kind?: string;
  isPreferred: boolean;
  hasEdit: boolean;
  hasCommand: boolean;
}

/**
 * Quick fixes and source actions are the one kind of edit an agent should not be
 * asked to hand-write: "add the missing import" is a provider call, and guessing
 * the import path from memory is how a workspace ends up with invented modules.
 */
export async function codeActions(opts: CodeActionOptions): Promise<{
  file: string;
  range: string;
  actions: ActionSummary[];
  applied?: string;
  saved: false;
  note?: string;
}> {
  const input = (opts.file ?? "").trim();
  if (!input) throw new PathError("file is required");
  const uri = resolveFileUri(input);
  const doc = await vscode.workspace.openTextDocument(uri);
  const start = toPosition(doc, opts.line ?? 1, opts.character ?? 1);
  const end =
    opts.endLine === undefined
      ? start
      : toPosition(doc, opts.endLine, opts.endCharacter ?? opts.character ?? 1);
  const range = new vscode.Range(start, end);
  // A CodeActionKind cannot be constructed for arbitrary strings, so the provider
  // is asked for everything and the filter runs on the returned kind value.
  const found =
    (await vscode.commands.executeCommand<vscode.CodeAction[]>(
      "vscode.executeCodeActionProvider",
      uri,
      range,
      undefined,
      40,
    )) ?? [];
  const wanted = opts.kind
    ? found.filter((a) => {
        const value = a.kind?.value ?? "";
        return value === opts.kind || value.startsWith(opts.kind + ".");
      })
    : found;
  // Measured on this build: the TypeScript language service answers
  // executeCodeActionProvider with quickfix/refactor kinds only — `source.organizeImports`
  // and `source.fixAll` are implemented as commands, so a kind-filtered query comes back
  // empty no matter which range is passed. Fall back to the equivalent editor command
  // instead of reporting "no actions" for an action the editor itself can perform.
  const SOURCE_COMMANDS: Record<string, string> = {
    "source.organizeImports": "editor.action.organizeImports",
    "source.fixAll": "editor.action.fixAll",
  };
  const sourceCommand = opts.kind ? SOURCE_COMMANDS[opts.kind] : undefined;
  const rangeText = [start.line + 1, start.character + 1, end.line + 1, end.character + 1].join(":");
  if (sourceCommand && !wanted.length && (opts.apply || opts.title)) {
    await vscode.window.showTextDocument(doc, { preview: false });
    await vscode.commands.executeCommand(sourceCommand);
    return {
      file: relPath(uri),
      range: rangeText,
      actions: [],
      applied: sourceCommand,
      saved: false,
      note: `语言服务没有把 ${opts.kind} 暴露成 code action（本机实测如此），已改用编辑器命令 ${sourceCommand} 应用；改动在编辑器缓冲里，未自动保存。`,
    };
  }
  const actions = wanted.map((a) => ({
    title: a.title,
    kind: a.kind?.value,
    isPreferred: !!a.isPreferred,
    hasEdit: !!a.edit,
    hasCommand: !!a.command,
  }));
  let applied: string | undefined;
  let note: string | undefined;
  const target = opts.title
    ? wanted.find((a) => a.title === opts.title)
    : opts.apply
      ? wanted.find((a) => a.isPreferred) ?? wanted[0]
      : undefined;
  if (opts.title || opts.apply) {
    if (!target) {
      note = "没有匹配的 code action 可应用。";
    } else {
      if (target.edit) await vscode.workspace.applyEdit(target.edit);
      if (target.command) {
        await vscode.commands.executeCommand(target.command.command, ...(target.command.arguments ?? []));
      }
      applied = target.title;
    }
  }
  if (!applied && !actions.length) {
    note = sourceCommand
      ? `${opts.kind} 在本机不走 code action provider，只能作为命令应用：加 apply:true（或 title 指定）即可执行 ${sourceCommand}。`
      : "该位置没有可用的 code action；试试把 line/character 放到错误行上，或去掉 kind 过滤先看全部动作。";
  } else if (applied) {
    note = "改动已作为编辑器编辑应用（可撤销），未自动保存；确认后再保存或用 apply_edit 走 diff 审阅。";
  }
  return {
    file: relPath(uri),
    range: [start.line + 1, start.character + 1, end.line + 1, end.character + 1].join(":"),
    actions,
    applied,
    saved: false,
    note,
  };
}
