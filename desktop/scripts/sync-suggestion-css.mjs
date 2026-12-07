// Writes src/suggestion-ui.css from the shared suggestion stylesheet string.
// The app CSP (style-src 'self') forbids injected <style> tags, so the
// webviews link this file; a test fails when it drifts from the string.
// Run from the desktop folder: node scripts/sync-suggestion-css.mjs
import { build } from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const here = path.dirname(new URL(import.meta.url).pathname);
const source = path.resolve(here, "../../src/shared/suggestions/ui/styles.ts");
const target = path.resolve(here, "../src/suggestion-ui.css");
const dir = await mkdtemp(path.join(tmpdir(), "gloss-css-"));
try {
  const out = path.join(dir, "styles.mjs");
  await build({ entryPoints: [source], bundle: true, format: "esm", outfile: out, logLevel: "silent" });
  const { SUGGESTION_UI_CSS } = await import(pathToFileURL(out).href);
  await writeFile(target, `${SUGGESTION_UI_CSS}\n`);
  console.log(`wrote ${target}`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
