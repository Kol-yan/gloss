import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "@/server/db/connection";
import { migrate } from "@/server/db/migrate";

const [mode, file, migrationsDir, marker] = process.argv.slice(2);
if (!mode || !file || !migrationsDir || !marker) throw new Error("Missing child arguments");

if (mode === "pause-migration") {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA cache_size = 1; PRAGMA cache_spill = ON; PRAGMA wal_autocheckpoint = 0");
  db.function("migration_checkpoint", () => {
    writeFileSync(marker, "inside migration transaction");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
    return 1;
  });
  migrate(db, migrationsDir);
  db.close();
} else if (mode === "open-after-lock") {
  const probe = new DatabaseSync(file);
  let locked = false;
  try {
    probe.exec("PRAGMA busy_timeout = 0");
    try {
      migrate(probe, migrationsDir);
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error;
      locked = true;
    }
  } finally {
    probe.close();
  }
  if (!locked) throw new Error("Migration unexpectedly succeeded while the other process held the write lock");
  writeFileSync(marker, "second writer observed the lock");
  const db = openDatabase(file, { migrationsDir });
  db.close();
  writeFileSync(`${marker}.opened`, "opened");
} else {
  throw new Error(`Unknown child mode: ${mode}`);
}
