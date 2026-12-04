import * as crypto from "crypto";
import * as os from "os";
import * as path from "path";

/**
 * Deterministic per-workspace channel name.
 * The workspace path is normalized to forward slashes and lower-cased so that
 * "C:/Repo" and "c:/repo" map to the same channel (upstream tools shipped this bug).
 */
export function workspaceKey(workspacePath: string): string {
  return workspacePath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function channelHash(workspacePath: string): string {
  return crypto.createHash("md5").update(workspaceKey(workspacePath)).digest("hex").slice(0, 8);
}

export function pipePath(workspacePath: string): string {
  const hash = channelHash(workspacePath);
  if (process.platform === "win32") {
    return "\\\\.\\pipe\\vscode-agent-bridge-" + hash;
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "vscode-agent-bridge", "vsab-" + hash + ".sock");
  }
  const base = process.env.XDG_RUNTIME_DIR || path.join(os.homedir(), ".local", "share", "vscode-agent-bridge");
  return path.join(base, "vsab-" + hash + ".sock");
}

export function isWindowsPipe(p: string): boolean {
  return p.startsWith("\\\\.\\pipe\\");
}
