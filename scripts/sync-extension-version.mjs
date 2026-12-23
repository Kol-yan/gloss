// Copies the numbers of `version_name` in the extension manifest (0.2.0 of
// 0.2.0-beta.1) into `version`. Release-please can write only full versions,
// and browsers refuse a suffix in `version`, so the release workflow runs this
// on the release pull request.
import { readFileSync, writeFileSync } from "node:fs";

const file = process.argv[2] ?? new URL("../extension/manifest.json", import.meta.url);
const source = readFileSync(file, "utf8");
const numbers = /^(\d+\.\d+\.\d+)(?:-[a-z]+\.\d+)?$/.exec(JSON.parse(source).version_name)?.[1];
if (!numbers) throw new Error("extension/manifest.json has no usable version_name");
writeFileSync(file, source.replace(/^( {2}"version": ")[^"]*/m, `$1${numbers}`));
console.log(`extension version ${numbers}`);
