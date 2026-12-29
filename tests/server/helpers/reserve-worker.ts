// Child process used by budget.test.ts to contend for the same database file
// from a separate OS process. Prints {"made": n, "replayed": n}.
import { reserve } from "../../../src/server/budget";
import { loadConfig } from "../../../src/server/config";
import { openDatabase } from "../../../src/server/db";

// Keep stdout as the result channel for the parent process.
console.info = console.error;

const [dbPath, learnerId, attempts, timestamp] = process.argv.slice(2);

const db = openDatabase(dbPath);
const config = loadConfig({});
const counts = { made: 0, replayed: 0 };

for (let i = 0; i < Number(attempts); i++) {
  const { replay } = reserve(
    { learnerId, kind: "proofread", requestId: `request-${i}`, units: 1, maxCostMicros: 1000 },
    { db, config, now: new Date(timestamp) },
  );
  counts[replay ? "replayed" : "made"]++;
}
db.close();
console.log(JSON.stringify(counts));
