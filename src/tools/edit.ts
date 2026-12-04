import * as vscode from "vscode";
import { buildWorkspaceEdit, formatDocument, prepareEdits, reviewEdit } from "../services/edit";
import { openFiles } from "../services/nav";
import { renameSymbol } from "../services/symbols";
import { relPath, resolveFileUri } from "../services/workspace";
import type { ToolDefinition } from "../core/types";

export const editTools: ToolDefinition[] = [
  {
    name: "propose_edit",
    group: "edit",
    title: "Propose edit (human in the loop)",
    description:
      "Apply changes only after a human accepts them: the extension opens a VS Code diff of the proposed content and waits for approval. " +
      "Preferred over apply_edit for anything non-trivial. Each edit spec is {file, newContent} or {file, oldText, newText} or {file, startLine, endLine, newText}.",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        edits: {
          type: "array",
          description: "Edit specs to apply together.",
          items: {
            type: "object",
            properties: {
              file: { type: "string" },
              newContent: { type: "string" },
              oldText: { type: "string" },
              newText: { type: "string" },
              startLine: { type: "number" },
              endLine: { type: "number" },
            },
            required: ["file"],
            additionalProperties: false,
          },
        },
        timeoutMs: { type: "number", description: "How long to wait for the human (default 120000).", default: 120000 },
      },
      required: ["edits"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const prepared = await prepareEdits(args.edits as never);
      if (!prepared.length) return { applied: false, message: "no effective change (content identical)" };
      const decision = await reviewEdit(prepared, (args.timeoutMs as number) ?? 120000);
      if (!decision.accepted) {
        ctx.log("propose_edit rejected: " + (decision.reason ?? "unknown"));
        return { applied: false, reason: decision.reason ?? "rejected", files: prepared.map((p) => p.label) };
      }
      const ok = await vscode.workspace.applyEdit(buildWorkspaceEdit(prepared));
      const saved = ok ? await vscode.workspace.saveAll(false) : false;
      return { applied: ok, saved, files: prepared.map((p) => p.label) };
    },
  },
  {
    name: "apply_edit",
    group: "edit",
    title: "Apply edit directly",
    description:
      "Apply edits immediately without a diff preview. Gated by vsab.security.approvalMode. Same edit spec format as propose_edit.",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              file: { type: "string" },
              newContent: { type: "string" },
              oldText: { type: "string" },
              newText: { type: "string" },
              startLine: { type: "number" },
              endLine: { type: "number" },
            },
            required: ["file"],
            additionalProperties: false,
          },
        },
        save: { type: "boolean", default: true },
      },
      required: ["edits"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const prepared = await prepareEdits(args.edits as never);
      if (!prepared.length) return { applied: false, message: "no effective change" };
      const ok = await vscode.workspace.applyEdit(buildWorkspaceEdit(prepared));
      const savedFiles: string[] = [];
      const saveErrors: string[] = [];
      if (ok && args.save !== false) {
        // saveAll() reports success for documents it never actually wrote (files opened only in memory),
        // so each target is saved individually and the disk is the arbiter of truth.
        for (const item of prepared) {
          const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === item.uri.fsPath);
          let saved = false;
          if (doc && doc.isDirty) {
            try {
              saved = await doc.save();
            } catch (err) {
              saved = false;
              saveErrors.push(item.label + ": " + (err as Error).message);
            }
          }
          if (!saved) {
            try {
              await vscode.workspace.fs.writeFile(item.uri, Buffer.from(item.after, "utf8"));
              saved = true;
            } catch (err) {
              saveErrors.push(item.label + ": " + (err as Error).message);
            }
          }
          if (saved) savedFiles.push(item.label);
        }
      }
      ctx.log("apply_edit " + (ok ? "ok" : "failed") + " files=" + prepared.length + " saved=" + savedFiles.length);
      return {
        applied: ok,
        saved: savedFiles.length === prepared.length,
        files: prepared.map((p) => p.label),
        savedFiles,
        saveErrors,
      };
    },
  },
  {
    name: "rename_symbol",
    group: "edit",
    title: "Rename symbol",
    description: "LSP-powered rename across the whole workspace, including imports. Requires the cursor to be on the symbol.",
    dangerous: true,
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        line: { type: "number", default: 1 },
        character: { type: "number", default: 1 },
        newName: { type: "string" },
      },
      required: ["file", "newName"],
      additionalProperties: false,
    },
    handler: async (args) =>
      renameSymbol({
        file: args.file as string,
        line: (args.line as number) ?? 1,
        character: (args.character as number) ?? 1,
        newName: args.newName as string,
      }),
  },
  {
    name: "open_files",
    group: "edit",
    title: "Open files",
    description: "Open files in the editor, optionally at a position, so the human can see what the agent is working on.",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          items: {
            type: "object",
            properties: { file: { type: "string" }, line: { type: "number" }, character: { type: "number" } },
            required: ["file"],
            additionalProperties: false,
          },
        },
        preview: { type: "boolean", default: false },
        focus: { type: "boolean", default: true },
      },
      required: ["files"],
      additionalProperties: false,
    },
    handler: async (args) => openFiles(args as never),
  },
  {
    name: "format_document",
    group: "edit",
    title: "Format document",
    description: "Run the configured formatter on a file (or the active editor).",
    inputSchema: {
      type: "object",
      properties: { file: { type: "string" } },
      additionalProperties: false,
    },
    handler: async (args) => formatDocument(args.file as string | undefined),
  },
  {
    name: "read_file_range",
    group: "edit",
    title: "Read file range",
    description:
      "Read a line range from a file as the editor sees it (including unsaved buffers). Prefer this over shell cat when the file may be dirty.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        startLine: { type: "number", default: 1 },
        endLine: { type: "number", description: "Inclusive. Defaults to startLine + 199." },
      },
      required: ["file"],
      additionalProperties: false,
    },
    handler: async (args) => {
      const uri = resolveFileUri(args.file as string);
      const doc = await vscode.workspace.openTextDocument(uri);
      const start = Math.max(1, (args.startLine as number) ?? 1);
      const end = Math.min(doc.lineCount, (args.endLine as number) ?? start + 199);
      const lines: string[] = [];
      for (let i = start; i <= end; i++) lines.push(i + "\t" + doc.lineAt(i - 1).text);
      return {
        file: relPath(uri),
        dirty: doc.isDirty,
        totalLines: doc.lineCount,
        range: start + "-" + end,
        content: lines.join("\n"),
      };
    },
  },
];
