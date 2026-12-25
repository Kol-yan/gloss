import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { EMBEDDED_URL, ROOT, embeddedServerEnv } from "./env";

// W117 embedded scenario only: production build, embedded local (Mac app)
// engine, mock provider behind server-synced Groq configuration.
export default defineConfig({
  testDir: ".",
  testMatch: ["embedded-browser-key.spec.ts", "mac-follow.spec.ts"],
  outputDir: process.env.GLOSS_E2E_OUTPUT_DIR ?? path.join(os.tmpdir(), "gloss-e2e-embedded-results"),
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: { baseURL: EMBEDDED_URL, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npm run build && npm run start -- --hostname 127.0.0.1 --port ${new URL(EMBEDDED_URL).port}`,
    cwd: ROOT,
    url: `${EMBEDDED_URL}/api/health`,
    env: embeddedServerEnv(),
    reuseExistingServer: process.env.GLOSS_E2E_REUSE_SERVER === "true",
    timeout: 240_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
