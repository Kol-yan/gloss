import { DatabaseSync } from "node:sqlite";

// A copy of the database outlives "Forget my texts" and checked-text retention,
// so it never holds text those boundaries erase, nor a saved provider key.
// Dictation history has no age limit on this computer, but backup copies erase it.
// The learner's sentences behind accepted corrections go too: the
// database drops them after 30 days, a copy would not. A grammar point keeps its
// rule, short phrase and progress, and gets a new example with the next mistake.
// Keep this list in step with forgetTexts in text-storage.ts and with any new
// column that holds checked text.
// The copy may have an older schema: a table or column it lacks is skipped.
const BLANKED: Record<string, Record<string, string>> = {
  suggestions: { original: "''", replacement: "''", reason: "''", meaning: "NULL", ipa: "NULL" },
  check_runs: { text_hash: "''" },
  detect_runs: { fingerprint: "''", response_json: "CASE WHEN status = 'ok' THEN '{}' END" },
  learner_provider_keys: { sealed: "NULL" },
  grammar_points: { example_wrong: "NULL", example_right: "NULL", example_start: "NULL" },
};
const EMPTIED = [
  "sentence_results", "sentence_facts", "sentence_memory_legacy", "fix_decisions", "fix_decision_rate",
  "mistake_events", "grammar_rewrite_tasks", "dictation_history",
];

export function eraseCheckedTexts(copyPath: string): void {
  const db = new DatabaseSync(copyPath);
  try {
    // One plain file: no journal beside it, and erased bytes are overwritten.
    db.exec("PRAGMA journal_mode = MEMORY; PRAGMA secure_delete = ON; PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN");
    for (const [table, values] of Object.entries(BLANKED)) {
      const columns = db.prepare("SELECT name, \"notnull\" AS required FROM pragma_table_info(?)").all(table);
      const present = columns.filter((column) => Object.hasOwn(values, String(column.name)));
      if (present.length === 0) continue;
      // Early databases require a stored key, so there the whole row goes.
      if (present.some((column) => column.required === 1 && values[String(column.name)] === "NULL")) {
        db.exec(`DELETE FROM ${table}`);
        continue;
      }
      db.exec(`UPDATE ${table} SET ${present.map(({ name }) => `${name} = ${values[String(name)]}`).join(", ")}`);
    }
    for (const table of EMPTIED) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
        db.exec(`DELETE FROM ${table}`);
      }
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
