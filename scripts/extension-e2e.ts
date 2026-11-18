// Runs the extension end-to-end specs. One spec starts the standalone app
// server, so this builds the app first when `.next/standalone/server.js` is
// missing. An existing build is reused and never rebuilt here.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const server = path.join(root, ".next", "standalone", "server.js");

function run(command: string, args: string[]): number {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  return result.status ?? 1;
}

if (!existsSync(server)) {
  console.log("The standalone app server is missing (.next/standalone/server.js); running `npm run build` first.");
  const status = run("npm", ["run", "build"]);
  if (status !== 0 || !existsSync(server)) {
    console.error("The app build did not produce .next/standalone/server.js.");
    process.exit(status || 1);
  }
}

process.exit(run("npx", [
  "playwright", "test", "--config", "tests/extension-e2e/playwright.config.ts", "--workers=1",
  ...process.argv.slice(2),
]));
