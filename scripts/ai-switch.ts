// Usage: npm run ai -- on|off|status
import { readAiSwitch, setAiEnabled } from "../src/server/budget";
import { closeDb } from "../src/server/db";
import { loadLocalEnv } from "./env";

function main() {
  loadLocalEnv();
  const command = process.argv[2];
  if (command !== "on" && command !== "off" && command !== "status") {
    console.error("Usage: npm run ai -- on|off|status");
    process.exit(1);
  }

  if (command === "on") setAiEnabled(true);
  if (command === "off") setAiEnabled(false);

  const status = readAiSwitch();
  const word = (on: boolean) => (on ? "on" : "off");
  console.log(`AI_ENABLED (env, this shell): ${word(status.env)}`);
  console.log(`Runtime switch (database):    ${word(status.runtime)}`);
  console.log(`Cloud calls allowed:          ${status.env && status.runtime ? "yes" : "no"}`);
  closeDb();
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
