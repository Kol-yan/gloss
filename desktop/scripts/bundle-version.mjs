// Prints the Tauri config override for a bundle's two macOS version fields.
// CFBundleShortVersionString may hold only numbers, so the suffix of
// 0.1.0-alpha.1 is dropped there; the app itself shows the full version from
// Cargo.toml. GLOSS_BUILD, the release build number, becomes CFBundleVersion.
import { readFileSync } from "node:fs";

const config = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
const build = process.env.GLOSS_BUILD ?? "";
if (build && !/^[1-9]\d*$/.test(build)) throw new Error(`GLOSS_BUILD must be a positive integer, got ${build}`);
console.log(JSON.stringify({
  version: config.version.split("-")[0],
  ...(build ? { bundle: { macOS: { bundleVersion: build } } } : {}),
}));
