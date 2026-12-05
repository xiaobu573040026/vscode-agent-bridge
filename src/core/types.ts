import type * as vscode from "vscode";

export type ToolGroup = "sense" | "edit" | "run" | "collaborate";

/** Minimal JSON Schema subset used by tool input validation and MCP advertisement. */
export interface JsonSchema {
  type?: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description?: string;
  enum?: string[];
  default?: unknown;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean;
}

export type ApprovalMode = "always" | "destructive-only" | "never";

export interface ToolContext {
  workspaceFolder?: vscode.WorkspaceFolder;
  client: string;
  /** How much the human wants to be asked before risky work. Read per call. */
  approvalMode?: ApprovalMode;
  /** Ask the user to approve a dangerous action. Returns false when denied or unavailable. */
  requireApproval(reason: string): Promise<boolean>;
  log(message: string): void;
  /**
   * Aborted by notifications/cancelled. Long-running handlers must poll it:
   * a cancel that only drops the response would still leave writes on disk and
   * child processes running.
   */
  signal?: AbortSignal;
}

/** Any JSON-serialisable value a tool wants to return. */
export type ToolPayload = unknown;

export interface ToolDefinition {
  name: string;
  group: ToolGroup;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  /** Tools that mutate files, run processes or touch external state. */
  dangerous?: boolean;
  /** Runs without a workspace folder (discovery style tools). */
  global?: boolean;
  handler(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolPayload>;
}

export interface ToolCallResult {
  ok: boolean;
  text: string;
  isError: boolean;
  durationMs: number;
}

export interface AuditEntry {
  at: number;
  client: string;
  tool: string;
  ok: boolean;
  durationMs: number;
  summary: string;
  error?: string;
}

export interface ToolStat {
  calls: number;
  errors: number;
  totalMs: number;
  lastAt: number;
  samples: number[];
}
