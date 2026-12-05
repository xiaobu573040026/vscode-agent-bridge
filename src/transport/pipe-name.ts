import * as crypto from "crypto";
import * as os from "os";
import * as path from "path";

/**
 * Deterministic per-workspace channel name.
 * The workspace path is normalized to forward slashes; case is folded only where
 * the filesystem folds it too. Doing that on Linux made /home/u/Repo and
 * /home/u/repo share one channel, so the second window stole the first's socket.
 */
export function workspaceKey(workspacePath: string): string {
  const normalized = workspacePath.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "linux" ? normalized : normalized.toLowerCase();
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
