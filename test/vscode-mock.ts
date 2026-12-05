/* Minimal VS Code API stand-in so the bridge can be exercised outside the editor. */
export const version = "1.149.0-mock";

export class Position {
  constructor(public line: number, public character: number) {}
}

export class Range {
  constructor(public start: Position, public end: Position) {}
}

export class Selection {
  constructor(public anchor: Position, public active: Position) {}
  get start() { return this.anchor.line <= this.active.line ? this.anchor : this.active; }
  get end() { return this.anchor.line <= this.active.line ? this.active : this.anchor; }
}

export class Uri {
  scheme = "file";
  constructor(public fsPath: string) {}
  static file(p: string) { return new Uri(p); }
  static parse(s: string) { return new Uri(s.replace(/^file:\/\//, "")); }
  toString() { return "file://" + this.fsPath.replace(/\\/g, "/"); }
}

export class Location {
  constructor(public uri: Uri, public range: Range) {}
}

export class Diagnostic {
  source = "mock";
  code: string | number | undefined;
  constructor(public range: Range, public message: string, public severity: number = 0) {}
}

export const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2, Hint: 3 };

export const SymbolKind = {
  0: "File", 1: "Module", 2: "Namespace", 3: "Package", 4: "Class", 5: "Method",
  6: "Property", 7: "Field", 8: "Constructor", 9: "Enum", 10: "Interface", 11: "Function",
  12: "Variable", 13: "Constant", 14: "String", 15: "Number", 16: "Boolean", 17: "Array",
};

export class DocumentSymbol {
  constructor(public name: string, public detail: string, public kind: number, public range: Range, public selectionRange: Range, public children: DocumentSymbol[] = []) {}
}

export class SymbolInformation {
  constructor(public name: string, public kind: number, public containerName: string, public location: Location) {}
}

export class SourceBreakpoint {
  constructor(public location: Location, public enabled = true) {}
}

export class WorkspaceEdit {
  private edits: Array<{ uri: Uri; range: Range; text: string }> = [];
  replace(uri: Uri, range: Range, text: string) { this.edits.push({ uri, range, text }); }
  entries() { return this.edits.map((e) => [e.uri, [e]] as [Uri, unknown[]]); }
  get size() { return this.edits.length; }
}

const CONFIG: Record<string, unknown> = {
  "security.workspaceOnly": false,
  "security.approvalMode": "never",
  "security.commandAllowlist": ["workbench.action.*"],
  "tools.sense": true,
  "tools.edit": true,
  "tools.run": true,
  "tools.collaborate": true,
};

// Must be an absolute path on the host platform: the services resolve relative
// inputs with path.resolve(), and a Windows-style "C:/..." root is relative on POSIX.
const ROOT = process.platform === "win32" ? "C:/mock-workspace" : "/mock-workspace";

const folder = { name: "mock-workspace", index: 0, uri: new Uri(ROOT) };
// Second root so multi-root behaviour (one pipe per folder) is exercised.
const folderB = { name: "mock-second", index: 1, uri: new Uri(ROOT + "-second") };

export const workspaceFolders = [folder, folderB];

function makeDoc(uri: Uri, text: string) {
  const lines = text.split(/\r?\n/);
  return {
    uri,
    languageId: "typescript",
    isDirty: false,
    lineCount: lines.length,
    getText: () => text,
    lineAt: (i: number) => ({ text: lines[Math.max(0, Math.min(lines.length - 1, i))], range: new Range(new Position(i, 0), new Position(i, 0)) }),
    getWordRangeAtPosition: () => new Range(new Position(0, 0), new Position(0, 4)),
    positionAt: () => new Position(0, 0),
  };
}

const DISK: Record<string, string> = {};
const META: Record<string, { mtime: number; size: number }> = {};
const FROZEN: Record<string, string> = {};
let mockClock = 1;

const keyOf = (p: string) => p.replace(/\\/g, "/").toLowerCase();

export function __writeMockFile(path: string, text: string) {
  const key = keyOf(path);
  DISK[key] = text;
  META[key] = { mtime: ++mockClock, size: Buffer.byteLength(text, "utf8") };
}

/** Pin the buffer text VS Code keeps after an external write, so staleness is testable. */
export function __freezeMockDoc(path: string, text: string) {
  FROZEN[keyOf(path)] = text;
}

export const workspace = {
  workspaceFolders,
  getWorkspaceFolder: () => folder,
  getConfiguration: () => ({
    get: (key: string, def?: unknown) => (key in CONFIG ? CONFIG[key] : def),
    inspect: () => undefined,
  }),
  async openTextDocument(uriOrOptions: unknown) {
    if (typeof uriOrOptions === "object" && uriOrOptions && "content" in (uriOrOptions as Record<string, unknown>)) {
      return makeDoc(new Uri("untitled:Untitled-1"), String((uriOrOptions as Record<string, unknown>).content ?? ""));
    }
    const u = uriOrOptions as Uri;
    const diskKey = keyOf(u.fsPath);
    const cached = workspace.textDocuments.find((d) => (d as { uri: Uri }).uri.fsPath === u.fsPath);
    if (cached) return cached;
    const doc = makeDoc(u, FROZEN[diskKey] ?? DISK[diskKey] ?? DISK[u.fsPath] ?? "");
    workspace.textDocuments.push(doc);
    return doc;
  },
  async applyEdit() { return true; },
  fs: {
    async readFile(uri: Uri) {
      const key = keyOf(uri.fsPath);
      if (!(key in DISK)) throw new Error("ENOENT: " + uri.fsPath);
      return Buffer.from(DISK[key], "utf8");
    },
    async writeFile(uri: Uri, bytes: Uint8Array) {
      const key = keyOf(uri.fsPath);
      DISK[key] = Buffer.from(bytes).toString("utf8");
      META[key] = { mtime: ++mockClock, size: bytes.byteLength };
    },
    async stat(uri: Uri) {
      const meta = META[keyOf(uri.fsPath)];
      if (!meta) throw new Error("ENOENT: " + uri.fsPath);
      return { type: 1, ctime: meta.mtime, mtime: meta.mtime, size: meta.size };
    },
  },
  async saveAll() { return true; },
  onDidChangeConfiguration() { return { dispose() {} }; },
  textDocuments: [] as unknown[],
};

/** Mirror of the editor tab type the diff review closes afterwards. */
export class TabInputTextDiff {
  constructor(public original: Uri, public modified: Uri) {}
}

export const window = {
  activeTextEditor: undefined,
  createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
  createStatusBarItem: () => ({ text: "", tooltip: "", command: "", show() {}, hide() {}, dispose() {} }),
  createTerminal: () => ({ name: "mock", exitStatus: undefined, show() {}, sendText() {}, dispose() {} }),
  showInformationMessage: async () => undefined,
  showWarningMessage: async () => undefined,
  showErrorMessage: async () => undefined,
  showTextDocument: async (target: unknown) => {
    const uri = ((target as { uri?: Uri })?.uri ?? (target as Uri));
    const doc = await workspace.openTextDocument(uri);
    (window as unknown as { activeTextEditor: unknown }).activeTextEditor = { document: doc };
    return { document: doc };
  },
  onDidChangeActiveTextEditor: () => ({ dispose() {} }),
  onDidChangeTerminalShellIntegration: () => ({ dispose() {} }),
  tabGroups: { all: [] as { input: unknown }[], close: async () => undefined },
};

export const commands = {
  async getCommands() { return ["workbench.action.files.save", "workbench.action.closeAllEditors"]; },
  async executeCommand(cmd: string) {
    if (cmd === "vscode.executeDefinitionProvider") {
      return [new Location(new Uri(ROOT + "/def.ts"), new Range(new Position(2, 1), new Position(2, 5)))];
    }
    if (cmd === "vscode.executeReferenceProvider") {
      return [new Location(new Uri(ROOT + "/use.ts"), new Range(new Position(7, 3), new Position(7, 9)))];
    }
    if (cmd === "workbench.action.files.revert") {
      const active = (window.activeTextEditor as { document?: { uri?: Uri } } | undefined)?.document?.uri;
      if (active) {
        delete FROZEN[keyOf(active.fsPath)];
        const i = workspace.textDocuments.findIndex((d) => (d as { uri: Uri }).uri.fsPath === active.fsPath);
        if (i >= 0) workspace.textDocuments.splice(i, 1);
      }
      return undefined;
    }
    if (cmd === "vscode.executeWorkspaceSymbolProvider") {
      return [new SymbolInformation("mockSymbol", 11, "Mock", new Location(new Uri(ROOT + "/def.ts"), new Range(new Position(2, 1), new Position(2, 5))))];
    }
    return undefined;
  },
};

export const languages = {
  getDiagnostics(arg?: unknown) {
    const one = [
      new Diagnostic(new Range(new Position(4, 2), new Position(4, 8)), "mock type error", 0),
      new Diagnostic(new Range(new Position(9, 0), new Position(9, 4)), "mock lint hint", 3),
    ];
    if (arg instanceof Uri) return one;
    return [[new Uri(ROOT + "/a.ts"), one]];
  },
};

export const debug = {
  activeDebugSession: undefined as unknown,
  breakpoints: [] as unknown[],
  async startDebugging() { return true; },
  async stopDebugging() { return undefined; },
  addBreakpoints() {},
};

export const env = {
  async openExternal() { return true; },
  clipboard: { async writeText() {} },
};

export const StatusBarAlignment = { Left: 1, Right: 2 };
export const ViewColumn = { Active: -1, One: 1 };
export const TextEditorRevealType = { InCenter: 2 };
export const ConfigurationTarget = { Global: 1, Workspace: 2 };
