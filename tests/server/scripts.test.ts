// The Docker image has no tsx, so the AI switch ships as a bundled
// Node script (see the Dockerfile). This builds it the same way and checks that
// what it writes is what the server reads.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isAiEnabled } from "@/server/budget";
import { openDatabase } from "@/server/db";
import { testConfig } from "./helpers/db";

let dir: string;
let dbPath: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "glossy-scripts-"));
  dbPath = path.join(dir, "data", "glossy.db");
  execFileSync(
    path.resolve("node_modules/.bin/esbuild"),
    [
      "scripts/ai-switch.ts",
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--target=node26",
      `--outdir=${dir}/bundle`,
      "--out-extension:.js=.mjs",
      "--log-level=warning",
    ],
    { stdio: "pipe" },
  );
}, 60_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(script: string, args: string[]): string {
  return execFileSync(process.execPath, [path.join(dir, "bundle", script), ...args], {
    // Run from the repository root, where db/migrations lives, like the image's /app.
    cwd: process.cwd(),
    env: { ...process.env, GLOSSY_DATABASE_PATH: dbPath, GLOSSY_PUBLIC_URL: "https://glossy.example/" },
    stdio: ["ignore", "pipe", "pipe"],
  }).toString();
}

describe("bundled scripts", () => {
  it("ai-switch.mjs flips the runtime switch the server reads", () => {
    const read = () => {
      const db = openDatabase(dbPath);
      try {
        return isAiEnabled({ db, config: testConfig() });
      } finally {
        db.close();
      }
    };
    run("ai-switch.mjs", ["off"]);
    expect(read()).toBe(false);
    expect(run("ai-switch.mjs", ["status"])).toMatch(/Runtime switch \(database\):\s+off/);
    run("ai-switch.mjs", ["on"]);
    expect(read()).toBe(true);
  });
});
