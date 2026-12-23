// Checks the practice answer judge the app runs today. It is a short name for
// the model bench role `practice-output`, so there is one dataset, one prompt
// and one spend cap. Without --live it runs on the app's mock provider.
//
//   node --import tsx eval/run-evaluation.ts --live --cap-usd 0.25
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main as runBench, type RunDeps } from "./bench/run";

const DEFAULT_CAP_USD = "0.15";

export function benchArguments(argv: string[]): string[] {
  const rest = [...argv];
  const live = rest.indexOf("--live");
  if (live >= 0) rest.splice(live, 1);
  const cap = rest.indexOf("--cap-usd");
  if (cap >= 0) rest[cap] = "--max-usd";
  else rest.push("--max-usd", DEFAULT_CAP_USD);
  return ["--role", "practice-output", ...(live >= 0 ? [] : ["--dry-run"]), ...rest];
}

export function main(argv = process.argv.slice(2), deps: RunDeps = {}): Promise<number> {
  return runBench(benchArguments(argv), deps);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  }, (error: unknown) => {
    console.error(`evaluation failed: ${error instanceof Error ? error.name : "unknown error"}`);
    process.exitCode = 1;
  });
}
