import * as path from "path";
import * as vscode from "vscode";
import { activeFolder, describeLocation, openDocument, readLinePreview, relPath, resolveFileUri, toPosition } from "./workspace";

export interface SymbolHit {
  file: string;
  line: number;
  column: number;
  preview?: string;
}

async function locations(command: string, uri: vscode.Uri, pos: vscode.Position): Promise<SymbolHit[]> {
  const result = await vscode.commands.executeCommand<vscode.Location[] | vscode.LocationLink[] | undefined>(command, uri, pos);
  if (!result || !Array.isArray(result)) return [];
  const folder = activeFolder();
  const hits: SymbolHit[] = [];
  for (const item of result) {
    if (item instanceof vscode.Location) {
      hits.push({ file: relPath(item.uri, folder), line: item.range.start.line + 1, column: item.range.start.character + 1 });
    } else if (item && typeof item === "object" && "targetUri" in item) {
      const link = item as vscode.LocationLink;
      hits.push({ file: relPath(link.targetUri, folder), line: link.targetRange.start.line + 1, column: link.targetRange.start.character + 1 });
    }
  }
  return hits;
}

export interface SymbolInfoResult {
  file: string;
  line: number;
  column: number;
  symbol?: string;
  definition?: SymbolHit[];
  typeDefinition?: SymbolHit[];
  implementation?: SymbolHit[];
  references?: SymbolHit[];
  hover?: string;
  signature?: string;
}

export async function symbolInfo(opts: {
  file: string;
  line: number;
  character: number;
  kinds?: Array<"definition" | "typeDefinition" | "implementation" | "references" | "hover" | "signature">;
}): Promise<SymbolInfoResult> {
  const uri = resolveFileUri(opts.file);
  const doc = await openDocument(uri);
  const pos = toPosition(doc, opts.line, opts.character);
  const kinds = opts.kinds && opts.kinds.length ? opts.kinds : ["definition", "typeDefinition", "hover"];
  const result: SymbolInfoResult = { file: relPath(uri), line: opts.line, column: opts.character };
  const wordRange = doc.getWordRangeAtPosition(pos);
  if (wordRange) result.symbol = doc.getText(wordRange);

  for (const kind of kinds) {
    if (kind === "definition") result.definition = await locations("vscode.executeDefinitionProvider", uri, pos);
    else if (kind === "typeDefinition") result.typeDefinition = await locations("vscode.executeTypeDefinitionProvider", uri, pos);
    else if (kind === "implementation") result.implementation = await locations("vscode.executeImplementationProvider", uri, pos);
    else if (kind === "references") {
      const refs = await locations("vscode.executeReferenceProvider", uri, pos);
      result.references = refs;
    } else if (kind === "hover") {
      const hovers = await vscode.commands.executeCommand<vscode.Hover[] | undefined>("vscode.executeHoverProvider", uri, pos);
      if (hovers && hovers.length) {
        result.hover = hovers
          .map((h) => h.contents.map((c) => (typeof c === "string" ? c : c.value)).join("\n"))
          .join("\n---\n")
          .slice(0, 2000);
      }
    } else if (kind === "signature") {
      const sigs = await vscode.commands.executeCommand<vscode.SignatureHelp | undefined>("vscode.executeSignatureHelpProvider", uri, pos);
      if (sigs && sigs.signatures.length) {
        const index = Math.max(0, Math.min(sigs.signatures.length - 1, sigs.activeSignature ?? 0));
        const active = sigs.signatures[index];
        if (active) {
          result.signature =
            active.label +
            (active.documentation ? "\n" + (typeof active.documentation === "string" ? active.documentation : active.documentation.value) : "");
        }
      }
    }
  }

  if (result.definition) {
    for (const hit of result.definition.slice(0, 8)) {
      hit.preview = await readLinePreview(vscode.Uri.file(absOf(hit.file, uri)), hit.line, 0);
    }
  }
  return result;
}

function absOf(rel: string, fallback: vscode.Uri): string {
  // relPath() keeps an absolute path when the file sits outside every folder, so
  // concatenating it onto the folder root produced "<root>/C:/other/x.ts" and the
  // preview silently came back empty.
  if (path.isAbsolute(rel)) return rel;
  const folder = activeFolder();
  return folder ? path.join(folder.uri.fsPath, rel) : fallback.fsPath;
}

export async function references(opts: {
  file: string;
  line: number;
  character: number;
  includeDeclaration?: boolean;
  maxResults?: number;
}): Promise<{ total: number; hits: SymbolHit[] }> {
  const uri = resolveFileUri(opts.file);
  const doc = await openDocument(uri);
  const pos = toPosition(doc, opts.line, opts.character);
  const hits = await locations("vscode.executeReferenceProvider", uri, pos);
  // Dropping the first hit assumed the declaration is always listed first; LSP does
  // not guarantee that order. Compare positions instead.
  const here = relPath(uri, activeFolder());
  const filtered =
    opts.includeDeclaration === false
      ? hits.filter((hit) => !(hit.file === here && hit.line === opts.line && hit.column === opts.character))
      : hits;
  const max = Math.max(1, Math.min(500, opts.maxResults ?? 100));
  return { total: filtered.length, hits: filtered.slice(0, max) };
}

export interface OutlineNode {
  name: string;
  kind: string;
  line: number;
  column: number;
  detail?: string;
  children?: OutlineNode[];
}

function symbolKindName(kind: vscode.SymbolKind): string {
  return vscode.SymbolKind[kind] ?? String(kind);
}

function nodeRange(s: vscode.DocumentSymbol): vscode.Range {
  return s.selectionRange ?? s.range;
}

function fromDocumentSymbols(symbols: vscode.DocumentSymbol[]): OutlineNode[] {
  return symbols.map((s) => {
    const range = nodeRange(s);
    return {
      name: s.name,
      kind: symbolKindName(s.kind),
      line: range.start.line + 1,
      column: range.start.character + 1,
      detail: s.detail || undefined,
      children: s.children && s.children.length ? fromDocumentSymbols(s.children) : undefined,
    };
  });
}

/** Providers may answer with DocumentSymbol[] or SymbolInformation[]; never rely on instanceof across the RPC boundary. */
function outlineOf(items: Array<Record<string, unknown>>): OutlineNode[] {
  const first = items[0] ?? {};
  const isDocumentSymbol = "selectionRange" in first && !("location" in first);
  if (!isDocumentSymbol) {
    return items.map((raw) => {
      const s = raw as unknown as vscode.SymbolInformation;
      const range = s.location && s.location.range;
      return {
        name: s.name,
        kind: symbolKindName(s.kind),
        line: range ? range.start.line + 1 : 0,
        column: range ? range.start.character + 1 : 0,
        detail: s.containerName || undefined,
      };
    });
  }
  return fromDocumentSymbols(items as unknown as vscode.DocumentSymbol[]);
}

export async function documentOutline(file: string): Promise<{ file: string; nodes: OutlineNode[]; note?: string }> {
  const uri = resolveFileUri(file);
  const doc = await openDocument(uri);
  const call = () =>
    vscode.commands.executeCommand<Array<Record<string, unknown>> | undefined>("vscode.executeDocumentSymbolProvider", uri);

  let symbols = await call();
  let note: string | undefined;
  if (!symbols || !symbols.length) {
    // Some language providers only answer once the document is the active editor.
    try {
      await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: true });
      symbols = await call();
    } catch (err) {
      note = "could not focus the document: " + (err as Error).message;
    }
  }
  if (!symbols || !symbols.length) {
    return {
      file: relPath(uri),
      nodes: [],
      note: note ?? "no symbol provider answered for this document (is the language extension for this file type installed?)",
    };
  }
  return { file: relPath(uri), nodes: outlineOf(symbols) };
}

export async function workspaceSymbols(query: string, maxResults = 50): Promise<SymbolHit[]> {
  const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[] | undefined>(
    "vscode.executeWorkspaceSymbolProvider",
    query,
  );
  if (!symbols) return [];
  const folder = activeFolder();
  return symbols.slice(0, Math.max(1, Math.min(200, maxResults))).map((s) => ({
    file: relPath(s.location.uri, folder),
    line: s.location.range.start.line + 1,
    column: s.location.range.start.character + 1,
    preview: (symbolKindName(s.kind) + " " + s.name + (s.containerName ? " in " + s.containerName : "")).trim(),
  }));
}

export async function renameSymbol(opts: { file: string; line: number; character: number; newName: string }): Promise<{
  applied: boolean;
  filesChanged: string[];
  message: string;
}> {
  const uri = resolveFileUri(opts.file);
  const doc = await openDocument(uri);
  const pos = toPosition(doc, opts.line, opts.character);
  const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>(
    "vscode.executeDocumentRenameProvider",
    uri,
    pos,
    opts.newName,
  );
  if (!edit) return { applied: false, filesChanged: [], message: "no rename provider produced an edit" };
  const files = new Set<string>();
  const folder = activeFolder();
  for (const [changedUri] of edit.entries()) files.add(relPath(changedUri, folder));
  const applied = await vscode.workspace.applyEdit(edit);
  if (applied) {
    // applyEdit only changes buffers; without this the rename looked successful
    // while the files on disk still contained the old symbol.
    for (const [changedUri] of edit.entries()) {
      const changed = vscode.workspace.textDocuments.find((d) => d.uri.toString() === changedUri.toString());
      if (changed && changed.isDirty) await changed.save();
    }
  }
  return {
    applied,
    filesChanged: [...files],
    message: applied ? "renamed across " + files.size + " file(s)" : "workspace rejected the edit",
  };
}

export { describeLocation };
