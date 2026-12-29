// Settings shared by the Playwright config and the tests.
// Playwright loads the config in its runner and again in every worker. Workers
// inherit the runner's environment, so the database directory is made once.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const ROOT = path.resolve(__dirname, "../..");

const PORT = Number(process.env.GLOSS_E2E_PORT ?? 3721);
export const BASE_URL = `http://127.0.0.1:${PORT}`;

function dataDir(): string {
  const existing = process.env.GLOSS_E2E_DATA_DIR;
  if (existing) return existing;
  const dir = mkdtempSync(path.join(os.tmpdir(), "gloss-e2e-"));
  process.env.GLOSS_E2E_DATA_DIR = dir;
  // "exit" comes after the web server has stopped, when nothing holds the database open.
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Every setting the server reads is spelled out. Next never lets a local .env
// file override a variable that is already set, even to an empty string, so
// a developer's own keys and limits cannot leak into a run. Empty means the
// built-in default.
export function serverEnv(): Record<string, string> {
  return {
    GLOSSY_MODEL_MOCK: "true",
    GLOSSY_MODEL_MOCK_FAULT: process.env.GLOSS_E2E_MODEL_FAULT ?? "none",
    GLOSSY_MODEL_MOCK_DELAY_MS: process.env.GLOSS_E2E_MODEL_DELAY_MS ?? "0",
    GLOSS_PRACTICE_FIXTURES: "true",
    GLOSSY_DATABASE_PATH: path.join(dataDir(), "gloss.db"),
    GLOSSY_PUBLIC_URL: BASE_URL,
    // The sign-in of a copy run from source.
    GLOSS_LOCAL_GUEST_ACCESS: "true",
    AI_ENABLED: "true",
    DAILY_BUDGET_USD: process.env.GLOSS_E2E_DAILY_BUDGET_USD ?? "5",
    // Placeholders in the shape the server expects, so hosted access counts as
    // configured. Nothing is sent with them: the mock answers instead.
    META_API_KEY: "e2e-placeholder",
    // Unreachable on purpose, should a run ever start without the mock.
    META_API_BASE_URL: "http://127.0.0.1:9/v1",
    META_TEXT_MODEL: "",
    META_ASR_MODEL: "",
    // Key-shaped placeholder built at runtime; it is not a credential and never leaves the test process.
    OPENROUTER_API_KEY: ["sk", "or", "v1", "e2e-placeholder-key"].join("-"),
    OPENROUTER_FAST_MODEL: "",
    OPENROUTER_PROOFREAD_MODEL: "",
    OPENROUTER_FAST_PRICE_IN_PER_M: "",
    OPENROUTER_FAST_PRICE_OUT_PER_M: "",
    NEXT_TELEMETRY_DISABLED: "1",
  };
}

// The Mac app's engine: one learner, no sign-in from a browser, and no
// OpenRouter key on the server or in the browser. Provider keys arrive only
// from the app (see embedded-browser-key.spec.ts).
export const EMBEDDED_URL = `http://127.0.0.1:${Number(process.env.GLOSS_E2E_EMBEDDED_PORT ?? 3722)}`;
export const EMBEDDED_SECRET = ["e2e-embedded", "launch-secret"].join("-");

export function embeddedServerEnv(): Record<string, string> {
  return {
    ...serverEnv(),
    GLOSSY_PUBLIC_URL: EMBEDDED_URL,
    GLOSS_LOCAL_GUEST_ACCESS: "false",
    GLOSSY_EMBEDDED_LOCAL_MODE: "true",
    GLOSSY_EMBEDDED_LOCAL_SECRET: EMBEDDED_SECRET,
    OPENROUTER_API_KEY: "",
    // A separate database file inside the same temp dir.
    GLOSSY_DATABASE_PATH: path.join(dataDir(), "gloss-embedded.db"),
  };
}
