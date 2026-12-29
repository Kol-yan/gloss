// `npm run ai` writes the switch; this checks that the server reads the same one.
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
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function aiSwitch(command: string): string {
  return execFileSync(process.execPath, ["--import", "tsx", "scripts/ai-switch.ts", command], {
    cwd: process.cwd(),
    env: { ...process.env, GLOSSY_DATABASE_PATH: dbPath, GLOSSY_PUBLIC_URL: "http://127.0.0.1:4321" },
    stdio: ["ignore", "pipe", "pipe"],
  }).toString();
}

describe("the AI switch", () => {
  it("flips the runtime switch the server reads", { timeout: 60_000 }, () => {
    const read = () => {
      const db = openDatabase(dbPath);
      try {
        return isAiEnabled({ db, config: testConfig() });
      } finally {
        db.close();
      }
    };
    aiSwitch("off");
    expect(read()).toBe(false);
    expect(aiSwitch("status")).toMatch(/Runtime switch \(database\):\s+off/);
    aiSwitch("on");
    expect(read()).toBe(true);
  });
});
