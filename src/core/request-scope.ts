import { AsyncLocalStorage } from "async_hooks";
import type * as vscode from "vscode";

/**
 * The workspace folder a request belongs to. A multi-root window has one pipe per
 * root, so the folder must travel with the request instead of being guessed from
 * whatever editor happens to be focused. Every service reads it through
 * workspace.activeFolder(), which consults this store first.
 */
export const requestFolder = new AsyncLocalStorage<vscode.WorkspaceFolder | undefined>();
