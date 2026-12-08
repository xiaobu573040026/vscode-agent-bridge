import { build, context } from "esbuild";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

const watch = process.argv.includes("--watch");
const shared = {
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: true,
  minify: false,
  logLevel: "info",
};

/**
 * Emit the registry metadata the CLI inlines as its offline tool catalog.
 *
 * The CLI must stay standalone (no `vscode` import, no service layer), but its
 * tools/list has to stay identical to the extension's, so the catalog is built
 * from the real registry against the vscode mock and passed in as a constant.
 * Building it from a hand-maintained list would drift on the next tool added.
 */
async function buildCatalog() {
  const outfile = path.resolve("dist/.catalog.cjs");
  await build({
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node18",
    logLevel: "silent",
    entryPoints: ["src/tools/export-catalog.ts"],
    outfile,
    alias: { vscode: path.resolve("test/vscode-mock.ts") },
  });
  try {
    const json = execFileSync(process.execPath, [outfile], { encoding: "utf8", cwd: path.resolve(".") });
    const entries = JSON.parse(json);
    if (!Array.isArray(entries) || entries.length === 0) throw new Error("tool catalog came back empty");
    return JSON.stringify(entries);
  } finally {
    fs.rmSync(outfile, { force: true });
  }
}

const catalogJson = await buildCatalog();
console.log("[vsab] inlined " + JSON.parse(catalogJson).length + " tools into the CLI catalog");

const targets = [
  { ...shared, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", external: ["vscode"] },
  // The CLI never imports the vscode module, so it bundles standalone (stdio <-> named pipe bridge).
  {
    ...shared,
    entryPoints: ["src/cli.ts"],
    outfile: "dist/cli.js",
    external: [],
    define: { __VSAB_CATALOG__: catalogJson },
  },
];

if (watch) {
  const contexts = await Promise.all(targets.map((t) => context(t)));
  await Promise.all(contexts.map((c) => c.watch()));
  console.log("[vsab] watching...");
} else {
  await Promise.all(targets.map((t) => build(t)));
}
