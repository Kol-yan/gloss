import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { defaultMigrationsDir, migrate } from "@/server/db/migrate";

it("moves practice requests to their own quota without losing, doubling or repricing a row", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gloss-practice-quota-"));
  const db = new DatabaseSync(":memory:");
  try {
    for (const file of readdirSync(defaultMigrationsDir()).filter((name) => name < "0044")) {
      cpSync(path.join(defaultMigrationsDir(), file), path.join(dir, file));
    }
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db, dir);
    db.exec(`INSERT INTO learners (id, display_name, quota_profile, funding_source, created_at)
      VALUES ('l1', 'Learner', 'judge', 'hosted', '2026-12-22T00:00:00.000Z')`);
    const insert = db.prepare(`INSERT INTO usage_reservations
      (id, learner_id, kind, request_id, units, max_cost_micros, actual_cost_micros, status, created_at, settled_at, funding_source, role, reported_cost_micros)
      VALUES (?, 'l1', ?, ?, 1, 900, ?, ?, '2026-12-22T00:00:00.000Z', NULL, 'hosted', ?, ?)`);
    const roles = ["practice_pool", "practice_quality", "practice_translation", "word_meaning"];
    roles.forEach((role, index) => insert.run(role, "detect", `r-${index}`, 40 + index, "settled", role, 40 + index));
    insert.run("detect", "detect", "r-detect", null, "reserved", "detect", null);
    insert.run("practice_output", "evaluate", "r-output", null, "unknown", "practice_output", null);
    db.exec("INSERT INTO budget_dispatches (reservation_id, dispatched_at) VALUES ('practice_pool', '2026-12-22T00:00:00.000Z')");
    const rows = () => db.prepare("SELECT * FROM usage_reservations ORDER BY id").all() as Array<Record<string, unknown>>;
    const before = rows();

    expect(migrate(db)[0]).toBe("0044_practice_quota.sql");
    expect(rows()).toEqual(before.map((row) => ({ ...row, kind: roles.includes(String(row.role)) ? "practice" : row.kind, unbilled: null })));
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("SELECT reservation_id FROM budget_dispatches").all()).toEqual([{ reservation_id: "practice_pool" }]);
    expect(() => insert.run("again", "practice", "r-0", null, "reserved", "practice_pool", null)).toThrow(/UNIQUE/);
    expect(() => db.exec("UPDATE usage_reservations SET funding_source = 'byok' WHERE id = 'detect'")).toThrow(/funding cannot change/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
