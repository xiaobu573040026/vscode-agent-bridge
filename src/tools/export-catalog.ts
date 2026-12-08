/**
 * Build-time catalog export.
 *
 * esbuild bundles this against the vscode mock and the build script pipes its
 * stdout into a `define` entry for the CLI bundle. Standalone so the CLI never
 * pulls the handlers (and the whole service layer) into its bundle.
 */
import { toolCatalog } from "./catalog";

process.stdout.write(JSON.stringify(toolCatalog()));
