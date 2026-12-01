import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const SKIP_MARK = "Skipping the headless tray harness";
const TRAY_TEST = "tests/desktop-tray-menu.test.ts";
const CONFIG_URL = pathToFileURL(fileURLToPath(new URL("../vitest.config.ts", import.meta.url))).href;

function loadRealConfig(pathValue: string): { skipLines: string[]; exclude: unknown } {
  const script = [
    `const config = (await import(${JSON.stringify(CONFIG_URL)})).default;`,
    `process.stdout.write("EXCLUDE-JSON:" + JSON.stringify(config?.test?.exclude ?? null) + "\\n");`,
  ].join("\n");
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PATH: pathValue },
  });
  const lines = out.split("\n").filter((line) => line.length > 0);
  const skipLines = lines.filter((line) => line.includes(SKIP_MARK));
  const marker = lines.find((line) => line.startsWith("EXCLUDE-JSON:"));
  return { skipLines, exclude: marker ? JSON.parse(marker.slice("EXCLUDE-JSON:".length)) : null };
}

function ambientRustPresent(): boolean {
  try {
    execFileSync("rustc", ["--version"], { stdio: "pipe", timeout: 10_000 });
    execFileSync("cargo", ["--version"], { stdio: "pipe", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

describe("desktop test isolation", () => {
  it("excludes the headless tray harness with exactly one skip line when Rust is absent", () => {
    const emptyBin = mkdtempSync(join(tmpdir(), "gloss-no-rust-bin-"));
    try {
      const { skipLines, exclude } = loadRealConfig(emptyBin);
      expect(skipLines).toHaveLength(1);
      expect(Array.isArray(exclude)).toBe(true);
      expect(exclude).toContain(TRAY_TEST);
    } finally {
      rmSync(emptyBin, { recursive: true, force: true });
    }
  });

  it("matches the ambient toolchain: no skip and no exclusion when Rust exists", () => {
    const { skipLines, exclude } = loadRealConfig(process.env.PATH ?? "");
    if (ambientRustPresent()) {
      expect(skipLines).toHaveLength(0);
      expect(Array.isArray(exclude) && (exclude as string[]).includes(TRAY_TEST)).toBe(false);
    } else {
      expect(skipLines).toHaveLength(1);
      expect(exclude).toContain(TRAY_TEST);
    }
  });
});
