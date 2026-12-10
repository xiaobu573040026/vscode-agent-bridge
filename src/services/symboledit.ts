import * as vscode from "vscode";
import { openDocument, relPath, resolveFileUri } from "./workspace";

/**
 * Symbol-level editing: change a function by its name instead of by line numbers.
 *
 * An agent that counts lines gets the range wrong the moment the file shifts, and a
 * wrong range silently deletes the next function. Asking the language service for the
 * symbol's own range removes that class of mistake, and "not found" is a cheap,
 * explicit failure instead of a wrong write.
 *
 * One environment fact shapes everything here: `vscode.executeDocumentSymbolProvider`
 * in this host answers with flat SymbolInformation (name position only, no declaration
 * range, no children) for every file, including files inside a tsconfig project. So the
 * declaration range is derived by scanning from the name: brace balancing for
 * brace languages, statement terminator for the rest. Each result says which method
 * produced it (`resolvedBy`), because a scanned range is an approximation and a caller
 * that overwrites code deserves to know that.
 */
export interface SymbolSpan {
  /** Dotted path inside the file, e.g. "Class.method". */
  path: string;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
}

export type ResolvedBy = "provider" | "scan-braces" | "scan-statement";

interface Candidate {
  path: string;
  name: string;
  kind: string;
  nameRange: vscode.Range;
  /** Present only when the provider returned real DocumentSymbol objects. */
  declarationRange?: vscode.Range;
  container?: string;
}

function kindName(kind: vscode.SymbolKind): string {
  return vscode.SymbolKind[kind] ?? String(kind);
}

/**
 * Derive the end of a declaration by scanning from its first line.
 *
 * Braces are counted only at parenthesis depth zero, so `function f(a = {x: 1}) {}`
 * does not end at the object literal's closing brace. Strings, template strings and
 * comments are skipped so a `}` inside them cannot close the body early. When a
 * declaration has no body at all (`function f(): void;`, `type X = Y;`) the statement
 * terminator decides. Anything else (indentation languages, macros) falls back to the
 * single line and the caller is told the range is unusable for replacement.
 */
function scanDeclaration(
  doc: vscode.TextDocument,
  nameLine: number,
): { range: vscode.Range; how: ResolvedBy } {
  const start = new vscode.Position(nameLine, 0);
  let line = nameLine;
  let parenDepth = 0;
  let braceDepth = 0;
  let bodyStarted = false;
  let sawBrace = false;
  type State = "code" | "line-comment" | "block-comment" | "single" | "double" | "template";
  let state: State = "code";

  while (line < doc.lineCount) {
    const text = doc.lineAt(line).text;
    let col = 0;
    while (col < text.length) {
      const ch = text.charAt(col);
      const next = text.charAt(col + 1);
      if (state === "code") {
        if (ch === "/" && next === "/") {
          state = "line-comment";
          col += 2;
          continue;
        }
        if (ch === "/" && next === "*") {
          state = "block-comment";
          col += 2;
          continue;
        }
        if (ch === "'") {
          state = "single";
          col += 1;
          continue;
        }
        if (ch === '"') {
          state = "double";
          col += 1;
          continue;
        }
        if (ch === "`") {
          state = "template";
          col += 1;
          continue;
        }
        if (ch === "(") parenDepth += 1;
        else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === "{") {
          braceDepth += 1;
          sawBrace = true;
          if (parenDepth === 0) bodyStarted = true;
        } else if (ch === "}") {
          braceDepth -= 1;
          if (bodyStarted && braceDepth === 0) {
            let end = col + 1;
            while (end < text.length && /[;\s]/.test(text.charAt(end))) end += 1;
            return { range: new vscode.Range(start, new vscode.Position(line, end)), how: "scan-braces" };
          }
        } else if (ch === ";" && !sawBrace && depthIsZero(parenDepth, braceDepth)) {
          let end = col + 1;
          while (end < text.length && /\s/.test(text.charAt(end))) end += 1;
          return { range: new vscode.Range(start, new vscode.Position(line, end)), how: "scan-statement" };
        }
        col += 1;
        continue;
      }
      if (state === "line-comment") {
        col = text.length;
        continue;
      }
      if (state === "block-comment") {
        if (ch === "*" && next === "/") {
          state = "code";
          col += 2;
          continue;
        }
        col += 1;
        continue;
      }
      // Inside a string literal.
      if (ch === "\\") {
        col += 2;
        continue;
      }
      if (
        (state === "single" && ch === "'") ||
        (state === "double" && ch === '"') ||
        (state === "template" && ch === "`")
      ) {
        state = "code";
        col += 1;
        continue;
      }
      col += 1;
    }
    if (state === "line-comment") state = "code";
    line += 1;
  }
  // Declaration with no determinable end: report what was scanned (its original line
  // and whatever was consumed) so the caller sees "scan-statement" and can decide.
  const lastLine = Math.min(Math.max(line, nameLine), doc.lineCount - 1);
  return {
    range: new vscode.Range(start, doc.lineAt(lastLine).range.end),
    how: "scan-statement",
  };
}

function depthIsZero(parenDepth: number, braceDepth: number): boolean {
  return parenDepth === 0 && braceDepth === 0;
}

async function allSymbols(uri: vscode.Uri): Promise<Candidate[]> {
  const probe = () =>
    vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined>(
      "vscode.executeDocumentSymbolProvider",
      uri,
    );
  let raw = await probe();
  // The provider needs a moment after the document is first opened: the initial call
  // on a file the extension host has never parsed comes back empty, and the next one
  // answers. Two short retries make "first use on a cold file" reliable instead of
  // failing with a misleading "no symbols in this file".
  for (let attempt = 0; (!raw || !raw.length) && attempt < 2; attempt += 1) {
    await new Promise((r) => setTimeout(r, 400));
    raw = await probe();
  }
  if (!raw || !raw.length) return [];
  const candidates: Candidate[] = [];
  const first = raw[0] as unknown as Record<string, unknown>;
  // `instanceof vscode.DocumentSymbol` is false here even for real DocumentSymbol
  // results, so the shape decides: DocumentSymbol has selectionRange, SymbolInformation
  // has location. Same test as outlineOf() in services/symbols.ts.
  const hierarchical = "selectionRange" in first && !("location" in first);
  if (hierarchical) {
    const walk = (symbols: vscode.DocumentSymbol[], prefix: string): void => {
      for (const symbol of symbols) {
        const path = prefix ? prefix + "." + symbol.name : symbol.name;
        candidates.push({
          path,
          name: symbol.name,
          kind: kindName(symbol.kind),
          nameRange: symbol.selectionRange ?? symbol.range,
          declarationRange: symbol.range,
        });
        if (symbol.children && symbol.children.length) walk(symbol.children, path);
      }
    };
    walk(raw as unknown as vscode.DocumentSymbol[], "");
    return candidates;
  }
  for (const info of raw as unknown as vscode.SymbolInformation[]) {
    const container = info.containerName;
    candidates.push({
      path: container ? container + "." + info.name : info.name,
      name: info.name,
      kind: kindName(info.kind),
      nameRange: info.location.range,
      container,
    });
  }
  return candidates;
}

function matches(candidates: Candidate[], wanted: string): Candidate[] {
  const exact = candidates.filter((c) => c.path === wanted);
  if (exact.length) return exact;
  // Allow a nested symbol to be named without its container.
  return candidates.filter((c) => c.path.endsWith("." + wanted));
}

export interface SymbolTarget {
  span: SymbolSpan;
  range: vscode.Range;
  resolvedBy: ResolvedBy;
  document: vscode.TextDocument;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Find a member's declaration line inside a container, for providers that report only
 * top-level symbols. The match must look like a declaration (`name(` or `name =`), not a
 * call site, or `this.grow()` inside a sibling method would win.
 */
function findMemberLine(
  doc: vscode.TextDocument,
  container: vscode.Range,
  member: string,
): number | undefined {
  const escaped = escapeRegExp(member);
  const declaration = new RegExp(
    "^(?:export\\s+)?(?:async\\s+)?(?:get\\s+|set\\s+)?(?:public\\s+|private\\s+|protected\\s+|static\\s+|readonly\\s+|declare\\s+)*" +
      escaped +
      "\\s*(?:[(:<]|\\??\\s*[=;])",
  );
  for (let line = container.start.line + 1; line <= container.end.line; line += 1) {
    const text = doc.lineAt(line).text.trim();
    if (!text || text.startsWith("//") || text.startsWith("*") || text.startsWith("/*")) continue;
    if (declaration.test(text)) return line;
  }
  return undefined;
}

export interface ResolveOptions {
  /** Overwrite this range even if the language service reported a declaration range. */
  occurrence?: number;
}

/**
 * Resolve exactly one symbol. Ambiguity is an error listing the candidates rather than
 * a guess: two functions named `init` live in different classes, and picking the first
 * one edits code the caller never named.
 */
export async function resolveSymbol(file: string, name: string, occurrence?: number): Promise<SymbolTarget> {
  const uri = resolveFileUri(file);
  const document = await openDocument(uri);
  const candidates = await allSymbols(uri);
  if (!candidates.length) {
    throw new Error(
      "文件 " + relPath(uri) + " 没有符号信息：语言服务没有为该文件提供 documentSymbol（文件可能未在编辑器打开，或该类型没有语言扩展）",
    );
  }
  let hits = matches(candidates, name);
  if (!hits.length && name.includes(".")) {
    // This host's documentSymbol provider answers with top-level symbols only, so a
    // nested member never appears in its list. Resolve the container, scan its range,
    // then find the member's declaration line inside that range.
    const dot = name.lastIndexOf(".");
    const containerName = name.slice(0, dot);
    const memberName = name.slice(dot + 1);
    const container = matches(candidates, containerName)[0];
    if (container) {
      const containerRange =
        container.declarationRange ?? scanDeclaration(document, container.nameRange.start.line).range;
      const memberLine = findMemberLine(document, containerRange, memberName);
      if (memberLine !== undefined) {
        const scanned = scanDeclaration(document, memberLine);
        hits = [
          {
            path: name,
            name: memberName,
            kind: "Function",
            nameRange: new vscode.Range(memberLine, 0, memberLine, document.lineAt(memberLine).text.length),
            declarationRange: scanned.range,
          },
        ];
      }
    }
  }
  if (!hits.length) {
    const nearby = candidates
      .slice(0, 15)
      .map((c) => c.path + " (" + (c.nameRange.start.line + 1) + ")")
      .join(", ");
    throw new Error("在 " + relPath(uri) + " 里找不到符号 " + JSON.stringify(name) + "。现有符号：" + nearby);
  }
  if (hits.length > 1 && occurrence === undefined) {
    throw new Error(
      "符号 " +
        JSON.stringify(name) +
        " 有 " +
        hits.length +
        " 个候选，用 occurrence 指定第几个：" +
        hits.map((c, i) => i + ":" + c.path + "(" + (c.nameRange.start.line + 1) + ")").join(" "),
    );
  }
  const picked = hits[Math.min(occurrence ?? 0, hits.length - 1)];
  if (!picked) throw new Error("occurrence " + (occurrence ?? 0) + " 超出范围（共 " + hits.length + " 个候选）");

  let range: vscode.Range;
  let resolvedBy: ResolvedBy;
  if (picked.declarationRange) {
    range = picked.declarationRange;
    resolvedBy = "provider";
  } else {
    const scanned = scanDeclaration(document, picked.nameRange.start.line);
    range = scanned.range;
    resolvedBy = scanned.how;
  }
  return {
    span: {
      path: picked.path,
      name: picked.name,
      kind: picked.kind,
      startLine: range.start.line + 1,
      endLine: range.end.line + 1,
    },
    range,
    resolvedBy,
    document,
  };
}

export interface SymbolBodyResult {
  file: string;
  symbol: SymbolSpan;
  resolvedBy: ResolvedBy;
  replacedLines: { from: number; to: number };
  nowLines: { from: number; to: number };
  totalLines: number;
  preview: string;
}

/** Replace the whole declaration (signature + body) with new text. */
export async function replaceSymbolBody(opts: {
  file: string;
  symbol: string;
  body: string;
  occurrence?: number;
}): Promise<SymbolBodyResult> {
  const target = await resolveSymbol(opts.file, opts.symbol, opts.occurrence);
  let body = opts.body;
  if (target.document.getText().includes("\r\n")) {
    // Keep the file's line endings; mixing them turns a small edit into a whole-file diff.
    body = body.replace(/\r?\n/g, "\r\n");
  }
  const edit = new vscode.WorkspaceEdit();
  edit.replace(target.document.uri, target.range, body);
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) throw new Error("替换符号体失败：VS Code 拒绝了这次编辑");
  await target.document.save();
  const bodyLines = body.split(/\r?\n/).length;
  return {
    file: relPath(target.document.uri),
    symbol: target.span,
    resolvedBy: target.resolvedBy,
    replacedLines: { from: target.span.startLine, to: target.span.endLine },
    nowLines: { from: target.span.startLine, to: target.span.startLine + bodyLines - 1 },
    totalLines: target.document.lineCount,
    preview: body.split(/\r?\n/).slice(0, 3).join("\n"),
  };
}

export interface SymbolInsertResult {
  file: string;
  symbol: SymbolSpan;
  resolvedBy: ResolvedBy;
  atLine: number;
  insertedLines: number;
}

/** Insert text immediately before or after a symbol's declaration. */
export async function insertAroundSymbol(opts: {
  file: string;
  symbol: string;
  text: string;
  where: "before" | "after";
  occurrence?: number;
}): Promise<SymbolInsertResult> {
  const target = await resolveSymbol(opts.file, opts.symbol, opts.occurrence);
  const eol = target.document.getText().includes("\r\n") ? "\r\n" : "\n";
  const lines = opts.text.split(/\r?\n/);
  const edit = new vscode.WorkspaceEdit();
  let atLine: number;
  if (opts.where === "before") {
    atLine = target.range.start.line + 1;
    edit.insert(target.document.uri, new vscode.Position(target.range.start.line, 0), lines.join(eol) + eol);
  } else {
    const endLine = target.range.end.line;
    atLine = endLine + 2;
    edit.insert(
      target.document.uri,
      new vscode.Position(endLine, target.document.lineAt(endLine).text.length),
      eol + lines.join(eol),
    );
  }
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) throw new Error("插入失败：VS Code 拒绝了这次编辑");
  await target.document.save();
  return {
    file: relPath(target.document.uri),
    symbol: target.span,
    resolvedBy: target.resolvedBy,
    atLine,
    insertedLines: lines.length,
  };
}

/** Symbols that own the given line, innermost first — used to attach diagnostics to a symbol. */
export async function symbolsAtLine(file: string, line: number): Promise<SymbolSpan[]> {
  const uri = resolveFileUri(file);
  const document = await openDocument(uri);
  const candidates = await allSymbols(uri);
  const spans: SymbolSpan[] = [];
  for (const candidate of candidates) {
    const range = candidate.declarationRange ?? scanDeclaration(document, candidate.nameRange.start.line).range;
    if (line - 1 >= range.start.line && line - 1 <= range.end.line) {
      spans.push({
        path: candidate.path,
        name: candidate.name,
        kind: candidate.kind,
        startLine: range.start.line + 1,
        endLine: range.end.line + 1,
      });
    }
  }
  // Innermost first: the smallest enclosing range is the closest owner.
  return spans.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine));
}
