import { createHash } from "node:crypto";
import { cpus, totalmem } from "node:os";
import { getDb } from "@/server/db";
import { BuiltinIdleMinutes, type BuiltinIdleMinutes as BuiltinIdleMinutesValue } from "@/shared/contracts";
import type { BuiltinModel } from "./catalog";

const IDLE_MINUTES_KEY = "builtin_idle_minutes";
const MEDIAN_KEY_PREFIX = "builtin_median_ms";

function readSetting(key: string): string | undefined {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return typeof row?.value === "string" ? row.value : undefined;
}

function writeSetting(key: string, value: string): void {
  getDb().prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

export function readBuiltinIdleMinutes(defaultMinutes: BuiltinIdleMinutesValue): BuiltinIdleMinutesValue {
  switch (readSetting(IDLE_MINUTES_KEY)) {
    case "5": return 5;
    case "15": return 15;
    case "60": return 60;
    case "never": return "never";
    default: return defaultMinutes;
  }
}

export function writeBuiltinIdleMinutes(value: BuiltinIdleMinutesValue): void {
  writeSetting(IDLE_MINUTES_KEY, BuiltinIdleMinutes.parse(value).toString());
}

function medianKey(model: BuiltinModel): string {
  // Configuration-scoped data stays separate when a database backup moves to a different Mac.
  const machineConfig = JSON.stringify([cpus()[0]?.model ?? "unknown", totalmem()]);
  const machineKey = createHash("sha256").update(machineConfig).digest("hex");
  return `${MEDIAN_KEY_PREFIX}_${machineKey}_${model.id}_${model.sha256}`;
}

export function readBuiltinMedianMs(model: BuiltinModel): number | undefined {
  const stored = readSetting(medianKey(model));
  if (stored === undefined) return undefined;
  const medianMs = Number(stored);
  return Number.isFinite(medianMs) && medianMs > 0 ? medianMs : undefined;
}

export function writeBuiltinMedianMs(model: BuiltinModel, medianMs: number): void {
  if (!Number.isFinite(medianMs) || medianMs <= 0) throw new TypeError("medianMs must be a positive finite number");
  writeSetting(medianKey(model), String(medianMs));
}
