import * as path from "path";
import * as vscode from "vscode";
import { activeFolder, describeLocation, openDocument, readLinePreview, relPath, resolveFileUri, toPosition } from "./workspace";
import { resolveSymbol } from "./symboledit";

export interface SymbolHit {
  file: string;
  line: number;
  column: number;
  kind?: string;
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

export async function workspaceSymbols(query: string, maxResults = 50, kind?: string): Promise<SymbolHit[]> {
  const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[] | undefined>(
    "vscode.executeWorkspaceSymbolProvider",
    query,
  );
  if (!symbols) return [];
  const folder = activeFolder();
  const hits = symbols.slice(0, Math.max(1, Math.min(200, maxResults))).map((s) => ({
    file: relPath(s.location.uri, folder),
    line: s.location.range.start.line + 1,
    column: s.location.range.start.character + 1,
    kind: symbolKindName(s.kind),
    preview: (symbolKindName(s.kind) + " " + s.name + (s.containerName ? " in " + s.containerName : "")).trim(),
  }));
  // provider 的 query 只匹配名字、不认类型，所以 kind 必须在这里过滤：过滤后的 total 才是真实条数
  return kind ? hits.filter((hit) => (hit.kind ?? "").toLowerCase() === kind.toLowerCase()) : hits;
}

export async function renameSymbol(opts: { file: string; line: number; character: number; newName: string }): Promise<{
  applied: boolean;
  filesChanged: string[];
  message: string;
}> {
  const uri = resolveFileUri(opts.file);
  const doc = await openDocument(uri);
  const pos = toPosition(doc, opts.line, opts.character);
  // TypeScript 的 rename provider 对"打开了但没显示过"的文档会直接说
  // 「无法重命名此元素」。先让它成为活动编辑器再问一次。
  try {
    await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: true });
  } catch {
    /* 显示失败就照常继续，provider 自己会给答案 */
  }
  const askRename = async (): Promise<vscode.WorkspaceEdit | undefined> => {
    try {
      return await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>(
        "vscode.executeDocumentRenameProvider",
        uri,
        pos,
        opts.newName,
      );
    } catch {
      // TypeScript 在项目/文件刚被加载时直接抛「无法重命名此元素」；
      // 这不是"不可重命名"，只是还没准备好。
      return undefined;
    }
  };
  let edit = await askRename();
  if (!edit) {
    // 预热：能拿到 document symbols 就说明语言服务已把这个文件装进项目。
    await vscode.commands.executeCommand("vscode.executeDocumentSymbolProvider", uri);
    await new Promise((resolve) => setTimeout(resolve, 400));
    edit = await askRename();
  }
  if (!edit) {
    return {
      applied: false,
      filesChanged: [],
      message:
        "语言服务拒绝重命名（不可重命名的元素，或该文件尚未进入语言服务项目）。" +
        "位置：" + (opts.line) + ":" + (opts.character) + "（1 起）",
    };
  }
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

export interface SymbolDocumentationResult {
  file: string;
  line: number;
  hover: string[];
  definitions: SymbolHit[];
  typeDefinitions: SymbolHit[];
  note?: string;
}

function hoverStrings(contents: unknown[]): string[] {
  const out: string[] = [];
  for (const item of contents) {
    if (typeof item === "string") {
      out.push(item);
      continue;
    }
    const value = (item as { value?: string | { value: string } })?.value;
    if (typeof value === "string") out.push(value);
    else if (value && typeof value === "object" && typeof value.value === "string") out.push(value.value);
  }
  return out;
}

const DECLARATION_KEYWORDS =
  /^(?:export|default|declare|async|function|const|let|var|class|interface|type|enum|abstract|public|private|protected|static|readonly|namespace|module)\b/;

/**
 * Column of the first identifier that is not a declaration keyword.
 *
 * Hovering `export` or `function` returns nothing from most providers, so the default
 * column for a bare `line` has to skip past those or every declaration reads as "no docs".
 */
function identifierColumn(text: string): number {
  let offset = 0;
  let rest = text;
  for (;;) {
    const lead = rest.search(/\S/);
    if (lead < 0) return 0;
    offset += lead;
    rest = rest.slice(lead);
    const keyword = DECLARATION_KEYWORDS.exec(rest);
    if (!keyword) return offset;
    offset += keyword[0].length;
    rest = rest.slice(keyword[0].length);
  }
}

/**
 * Hover documentation plus definition/typeDefinition for one position.
 *
 * The position must sit on the symbol name: hovering column 0 of a declaration line often
 * returns nothing, which reads as "no documentation" when the truth is "wrong position".
 */
export interface LocatedPosition {
  uri: vscode.Uri;
  document: vscode.TextDocument;
  position: vscode.Position;
}

/**
 * One rule for turning `{file, line/character}` or `{file, symbol}` into a position.
 *
 * Hover, call hierarchy and signature help all fail the same way when handed a
 * declaration's first column: it holds `export`, not the identifier, and every provider
 * returns nothing there.
 */
export async function locatePosition(
  file: string,
  opts: { line?: number; character?: number; symbol?: string; occurrence?: number },
): Promise<LocatedPosition> {
  const uri = resolveFileUri(file);
  const document = await openDocument(uri);
  if (opts.symbol) {
    const symbol = opts.symbol;
    const target = await resolveSymbol(file, symbol, opts.occurrence);
    const startLine = target.range.start.line;
    const text = target.document.lineAt(startLine).text;
    const identifier = symbol.includes(".") ? symbol.slice(symbol.lastIndexOf(".") + 1) : symbol;
    const at = text.indexOf(identifier);
    return { uri, document, position: new vscode.Position(startLine, at >= 0 ? at : identifierColumn(text)) };
  }
  if (!opts.line) throw new Error("需要 line 或 symbol 之一来定位");
  const zeroLine = Math.max(0, Math.min(document.lineCount - 1, opts.line - 1));
  const text = document.lineAt(zeroLine).text;
  const zeroChar = opts.character ? Math.max(0, Math.min(text.length, opts.character - 1)) : identifierColumn(text);
  return { uri, document, position: new vscode.Position(zeroLine, zeroChar) };
}

function docString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const inner = (value as { value?: string })?.value;
  return typeof inner === "string" ? inner : undefined;
}

export async function symbolDocumentation(opts: {
  file: string;
  line?: number;
  character?: number;
  symbol?: string;
  occurrence?: number;
  maxChars?: number;
}): Promise<SymbolDocumentationResult> {
  const { uri, position } = await locatePosition(opts.file, opts);
  const hovers = await vscode.commands.executeCommand<vscode.Hover[] | undefined>(
    "vscode.executeHoverProvider",
    uri,
    position,
  );
  const limit = Math.max(0, opts.maxChars ?? 4000);
  const hover = (hovers ?? [])
    .flatMap((item) => hoverStrings(item.contents as unknown[]))
    .map((entry) => (entry.length > limit ? entry.slice(0, limit) + "\n…（截断）" : entry));

  const definitions = await locations("vscode.executeDefinitionProvider", uri, position);
  const allTypeDefinitions = await locations("vscode.executeTypeDefinitionProvider", uri, position);
  const typeDefinitions = allTypeDefinitions.slice(0, 8);

  const result: SymbolDocumentationResult = {
    file: relPath(uri),
    line: position.line + 1,
    hover,
    definitions,
    typeDefinitions,
  };
  if (!hover.length) {
    result.note =
      "该位置没有 hover 文档：确认位置落在符号名上（行首通常无效），或该语言服务未启动";
  } else if (allTypeDefinitions.length > typeDefinitions.length) {
    result.note =
      "typeDefinitions 只列了前 " + typeDefinitions.length + " 条（共 " + allTypeDefinitions.length + " 条）";
  }
  return result;
}

export interface CallNode {
  name: string;
  kind: string;
  file: string;
  line: number;
  column: number;
}

export interface CallRange {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface CallEdge {
  from: CallNode;
  to: CallNode;
  ranges: CallRange[];
}

export interface CallHierarchyResult {
  direction: "incoming" | "outgoing";
  root: CallNode;
  total: number;
  calls: CallEdge[];
  truncated: boolean;
  note?: string;
}

function toCallNode(item: vscode.CallHierarchyItem): CallNode {
  return {
    name: item.name,
    kind: vscode.SymbolKind[item.kind] ?? String(item.kind),
    file: relPath(item.uri),
    line: item.selectionRange.start.line + 1,
    column: item.selectionRange.start.character + 1,
  };
}

function toCallRanges(ranges: vscode.Range[]): CallRange[] {
  return ranges.map((range) => ({
    line: range.start.line + 1,
    column: range.start.character + 1,
    endLine: range.end.line + 1,
    endColumn: range.end.character + 1,
  }));
}

/**
 * Who calls this symbol, or what it calls — structurally, across files.
 *
 * Answers "who would break if I change this signature", which a text search only
 * approximates because it cannot tell a call site from a comment or a same-named method.
 */
export async function callHierarchy(opts: {
  file: string;
  line?: number;
  character?: number;
  symbol?: string;
  occurrence?: number;
  direction: "incoming" | "outgoing";
  maxResults?: number;
}): Promise<CallHierarchyResult> {
  const { uri, position } = await locatePosition(opts.file, opts);
  const items = await vscode.commands.executeCommand<vscode.CallHierarchyItem[] | undefined>(
    "vscode.prepareCallHierarchy",
    uri,
    position,
  );
  if (!items || !items.length) {
    throw new Error(
      "该位置没有可用的调用层级：确认位置落在函数/方法名上（不是行首），且该语言服务支持 call hierarchy",
    );
  }
  const rootItem = items[0];
  const max = Math.max(1, Math.min(opts.maxResults ?? 50, 200));
  const calls: CallEdge[] = [];
  let total = 0;

  if (opts.direction === "incoming") {
    const incoming =
      (await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[] | undefined>(
        "vscode.provideIncomingCalls",
        rootItem,
      )) ?? [];
    total = incoming.length;
    for (const call of incoming.slice(0, max)) {
      calls.push({ from: toCallNode(call.from), to: toCallNode(rootItem), ranges: toCallRanges(call.fromRanges) });
    }
  } else {
    const outgoing =
      (await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[] | undefined>(
        "vscode.provideOutgoingCalls",
        rootItem,
      )) ?? [];
    total = outgoing.length;
    for (const call of outgoing.slice(0, max)) {
      calls.push({ from: toCallNode(rootItem), to: toCallNode(call.to), ranges: toCallRanges(call.fromRanges) });
    }
  }

  const result: CallHierarchyResult = {
    direction: opts.direction,
    root: toCallNode(rootItem),
    total,
    calls,
    truncated: total > calls.length,
  };
  if (!total) {
    result.note = opts.direction === "incoming" ? "没有找到调用该符号的位置" : "该符号没有调用其他符号";
  } else if (result.truncated) {
    result.note = "只列了前 " + calls.length + " 条（共 " + total + " 条），可用 maxResults 放开";
  }
  return result;
}

export interface SignatureParameter {
  label: string;
  documentation?: string;
}

export interface SignatureEntry {
  label: string;
  documentation?: string;
  activeParameter?: number;
  parameters: SignatureParameter[];
}

export interface SignatureHelpResult {
  file: string;
  line: number;
  column: number;
  signatures: SignatureEntry[];
  activeSignature?: number;
  activeParameter?: number;
  note?: string;
}

/** Parameter hints for a call: what to pass, in what order, at which position. */
export async function signatureHelp(opts: {
  file: string;
  line?: number;
  character?: number;
  symbol?: string;
  occurrence?: number;
}): Promise<SignatureHelpResult> {
  const { uri, position } = await locatePosition(opts.file, opts);
  const help = await vscode.commands.executeCommand<vscode.SignatureHelp | undefined>(
    "vscode.executeSignatureHelpProvider",
    uri,
    position,
  );
  const signatures: SignatureEntry[] = (help?.signatures ?? []).map((sig) => ({
    label: sig.label,
    documentation: docString(sig.documentation),
    activeParameter: sig.activeParameter,
    parameters: (sig.parameters ?? []).map((param) => ({
      label:
        typeof param.label === "string"
          ? param.label
          : "[" + param.label[0] + "," + param.label[1] + "]",
      documentation: docString(param.documentation),
    })),
  }));
  const result: SignatureHelpResult = {
    file: relPath(uri),
    line: position.line + 1,
    column: position.character + 1,
    signatures,
  };
  if (typeof help?.activeSignature === "number") result.activeSignature = help.activeSignature;
  if (typeof help?.activeParameter === "number") result.activeParameter = help.activeParameter;
  if (!signatures.length) {
    result.note = "该位置没有参数提示：确认光标落在调用的括号内（不是函数名上）";
  }
  return result;
}

export interface DocumentLinkEntry {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  target?: string;
}

export interface DocumentLinksResult {
  file: string;
  total: number;
  links: DocumentLinkEntry[];
  truncated: boolean;
  note?: string;
}

/**
 * A markdown link provider hands back a root-relative Uri (`\badge\x.svg`), which is
 * absolute by Windows rules but means "relative to this document". Resolve it against
 * the file before reporting, or every relative link shows up as a bare fragment.
 */
function resolvedLinkTarget(base: vscode.Uri, target?: vscode.Uri): string | undefined {
  if (!target) return undefined;
  if (target.scheme !== "file") return target.toString();
  const absolute = /^[a-zA-Z]:[\\/]/.test(target.fsPath) || target.fsPath.startsWith("\\\\");
  const resolved = absolute ? target : vscode.Uri.joinPath(base, target.path);
  return relPath(resolved);
}

/** Every navigable link in a file (`import` specifiers, URLs the language knows how to resolve). */
export async function documentLinks(opts: { file: string; maxResults?: number }): Promise<DocumentLinksResult> {
  const uri = resolveFileUri(opts.file);
  await openDocument(uri);
  const raw =
    (await vscode.commands.executeCommand<vscode.DocumentLink[] | undefined>(
      "vscode.executeLinkProvider",
      uri,
    )) ?? [];
  const max = Math.max(1, Math.min(opts.maxResults ?? 100, 500));
  const links: DocumentLinkEntry[] = raw.slice(0, max).map((link) => ({
    line: link.range.start.line + 1,
    column: link.range.start.character + 1,
    endLine: link.range.end.line + 1,
    endColumn: link.range.end.character + 1,
    target: resolvedLinkTarget(uri, link.target),
  }));
  const result: DocumentLinksResult = {
    file: relPath(uri),
    total: raw.length,
    links,
    truncated: raw.length > links.length,
  };
  if (!raw.length) result.note = "该文件没有链接（或语言服务没有为它注册 link provider）";
  else if (result.truncated) result.note = "只列了前 " + links.length + " 条（共 " + raw.length + " 条）";
  return result;
}

export { describeLocation };
