// Usage: npm run learning:journal -- export --learner <id> --file <path>
//        npm run learning:journal -- import --learner <id> --file <path>
import { closeDb, getDb } from "../src/server/db";
import {
  exportLearningJournal,
  importLearningJournal,
  readLearningJournalFile,
  writeLearningJournalFile,
} from "../src/server/learning/events";
import { loadLocalEnv } from "./env";

function argumentsFor(args: string[]): { learnerId: string; filePath: string } {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if ((key !== "--learner" && key !== "--file") || !value || value.startsWith("--") || values.has(key)) {
      throw new TypeError("Invalid arguments");
    }
    values.set(key, value);
  }
  const learnerId = values.get("--learner");
  const filePath = values.get("--file");
  if (!learnerId || !filePath) throw new TypeError("Missing arguments");
  return { learnerId, filePath };
}

try {
  const [action, ...args] = process.argv.slice(2);
  if (action !== "export" && action !== "import") {
    throw new TypeError("Choose export or import");
  }
  const { learnerId, filePath } = argumentsFor(args);
  loadLocalEnv();
  const db = getDb();
  if (action === "export") {
    const journal = exportLearningJournal(db, learnerId);
    writeLearningJournalFile(filePath, journal);
    console.log(`Exported ${journal.events.length} learning events.`);
  } else {
    const result = importLearningJournal(db, learnerId, readLearningJournalFile(filePath));
    console.log(`Imported ${result.imported} learning events; ${result.alreadyPresent} already present.`);
  }
} catch {
  console.error("Learning journal command failed. Check the action, learner id, file path and local database.");
  process.exitCode = 1;
} finally {
  closeDb();
}
