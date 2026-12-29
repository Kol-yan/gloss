import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

function hasRustToolchain(): boolean {
  for (const tool of ["rustc", "cargo"]) {
    try {
      execFileSync(tool, ["--version"], { stdio: "pipe", timeout: 30_000 });
    } catch {
      return false;
    }
  }
  return true;
}

const rustAvailable = hasRustToolchain();
const rustHarness = ["tests/desktop-tray-menu.test.ts"];

if (!rustAvailable) {
  console.log("Skipping the headless tray harness: no Rust toolchain (rustc and cargo) on PATH.");
}

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    exclude: [...configDefaults.exclude, ...(rustAvailable ? [] : rustHarness)],
    environment: "node",
    // Tests write their dates in UTC. A test about another zone sets its own.
    // The server under test is a copy run from source, unless a test says otherwise.
    env: { TZ: "UTC", GLOSS_LOCAL_GUEST_ACCESS: "true" },
  },
});
