// Switches that belong to one provider. The catalog names them, this table
// says which ones a person turned on.
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../db";
import { runImmediate } from "../db/transaction";
import { getProviderDescriptor, ZERO_RETENTION } from "./catalog";

export function readProviderOptions(learnerId: string, provider: string, db: DatabaseSync = getDb()): ReadonlySet<string> {
  return new Set(db.prepare("SELECT name FROM learner_provider_options WHERE learner_id = ? AND provider = ?")
    .all(learnerId, provider).map((row) => String(row.name)));
}

export function wantsZeroRetention(learnerId: string, provider: string, db: DatabaseSync = getDb()): boolean {
  return readProviderOptions(learnerId, provider, db).has(ZERO_RETENTION);
}

/** Whether every name is a switch of this provider. */
export function areProviderOptions(provider: string, options: Readonly<Record<string, boolean>>): boolean {
  const known = getProviderDescriptor(provider)?.screen.options ?? [];
  return Object.keys(options).every((name) => known.some((option) => option.id === name));
}

export function saveProviderOptions(
  learnerId: string, provider: string, options: Readonly<Record<string, boolean>>, db: DatabaseSync = getDb(),
): void {
  if (!areProviderOptions(provider, options)) throw new TypeError("Unknown provider option");
  runImmediate(db, () => {
    for (const [name, on] of Object.entries(options)) {
      db.prepare(on
        ? "INSERT OR IGNORE INTO learner_provider_options (learner_id, provider, name) VALUES (?, ?, ?)"
        : "DELETE FROM learner_provider_options WHERE learner_id = ? AND provider = ? AND name = ?")
        .run(learnerId, provider, name);
    }
  });
}

export function clearProviderOptions(learnerId: string, provider: string, db: DatabaseSync = getDb()): void {
  db.prepare("DELETE FROM learner_provider_options WHERE learner_id = ? AND provider = ?").run(learnerId, provider);
}
