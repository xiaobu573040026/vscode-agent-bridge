import { build, context } from "esbuild";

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

const targets = [
  { ...shared, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", external: ["vscode"] },
  // The CLI never imports the vscode module, so it bundles standalone (stdio <-> named pipe bridge).
  { ...shared, entryPoints: ["src/cli.ts"], outfile: "dist/cli.js", external: [] },
];

if (watch) {
  const contexts = await Promise.all(targets.map((t) => context(t)));
  await Promise.all(contexts.map((c) => c.watch()));
  console.log("[vsab] watching...");
} else {
  await Promise.all(targets.map((t) => build(t)));
}
