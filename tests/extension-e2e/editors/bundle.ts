// Builds the page with the real editor libraries. They live in a package of
// their own in this folder, installed on first use from its lockfile, so the
// app and the extension package never depend on them.
import { build } from "esbuild";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const folder = path.resolve("tests/extension-e2e/editors");

export async function buildEditorPage(): Promise<string> {
  // npm writes this file last, so a broken install is repeated.
  if (!existsSync(path.join(folder, "node_modules/.package-lock.json"))) {
    await promisify(execFile)("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: folder });
  }
  const bundle = await build({
    entryPoints: [path.join(folder, "fixture.mjs")],
    absWorkingDir: folder,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
    logLevel: "error",
    write: false,
  });
  const script = bundle.outputFiles[0].text.replaceAll("</script", "<\\/script");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Editors</title><style>
    body { margin: 0; font: 16px/24px Arial; }
    .box { width: min(600px, calc(100vw - 48px)); margin: 24px; border: 1px solid #667; }
    .box [contenteditable] { min-height: 96px; padding: 8px; outline: none; white-space: pre-wrap; }
    .box p { margin: 0; }
  </style></head><body><div id="place"></div><script>${script}</script></body></html>`;
}
