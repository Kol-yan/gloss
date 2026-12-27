import { defineConfig } from "@playwright/test";
import { tmpdir } from "node:os";
import path from "node:path";

export default defineConfig({
  testDir: path.resolve(process.cwd(), "tests/extension-e2e"),
  testMatch: "**/*.spec.ts",
  outputDir: path.join(tmpdir(), "gloss-extension-e2e-results"),
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: "list",
});
