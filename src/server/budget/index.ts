// The ledger of model calls. A reservation is made before a call (reserve),
// claimed once by the transport, and closed after it (settle, or markUnknown
// when the outcome is lost). It holds the most the call may cost, so one
// request can neither be sent twice nor grow past the limit of its role.
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { UsageKind } from "@/shared/contracts";
import { getConfig, type AppConfig } from "../config";
import { getDb, immediate } from "../db";
import type { ServerDeps } from "../deps";
import {
  AiDisabledError,
  UnauthorizedError,
} from "../errors";
import { newId } from "../ids";
import { staleBefore } from "../stale";
import type { FundingSource } from "../models/access";
import { ModelHttpError, ModelOutputError, ModelProviderPausedError, TaskModelUnavailableError } from "../models/errors";
import { logModelRequest, sanitizeModelRequestRole, type ModelRequestTelemetry } from "../usage/request-telemetry";


export interface BudgetDeps extends ServerDeps {
  config?: AppConfig;
  // Per-operation telemetry attached by the caller (client, sentence count).
  telemetry?: ModelRequestTelemetry;
}

export type ReservationStatus = "reserved" | "settled" | "unknown";

export interface Reservation {
  id: string;
  learnerId: string;
  fundingSource: FundingSource;
  kind: UsageKind;
  requestId: string;
  units: number;
  maxCostMicros: number;
  actualCostMicros: number | null;
  status: ReservationStatus;
  createdAt: string;
  settledAt: string | null;
  // Model role that fixed the cost bound (e.g. "proofread"). Defaults to kind.
  role?: string;
}

export type ReserveResult = Reservation & {
  // True when this (learner, kind, requestId) was already reserved: nothing
  // was counted again and the earlier reservation is returned.
  replay: boolean;
};

export interface ReserveInput {
  learnerId: string;
  kind: UsageKind;
  requestId: string;
  // Operations for proofread/detect/evaluate, whole seconds for asrSeconds.
  units: number;
  // Upper bound on the call's cost in micro-dollars.
  maxCostMicros: number;
  // Model role for spend grouping. Defaults to kind.
  role?: string;
}

const AI_ENABLED_KEY = "ai_enabled";

export function reserve(input: ReserveInput, deps: BudgetDeps = {}): ReserveResult {
  assertInteger("units", input.units, 1);
  assertInteger("maxCostMicros", input.maxCostMicros, 0);
  if (!input.requestId) throw new TypeError("requestId is required");

  const config = deps.config ?? getConfig();
  const now = deps.now ?? new Date();
  const role = normalizeRole(input.role, input.kind);

  const persist = (db: DatabaseSync): ReserveResult => {
    sweepStaleReservations(db, now);

    const existing = db
      .prepare(
        "SELECT * FROM usage_reservations WHERE learner_id = ? AND kind = ? AND request_id = ?",
      )
      .get(input.learnerId, input.kind, input.requestId);
    if (existing) return { ...toReservation(existing), replay: true };

    if (!aiSwitchOn(db, config)) throw new AiDisabledError();

    const learner = db
      .prepare("SELECT funding_source FROM learners WHERE id = ? AND deleted_at IS NULL")
      .get(input.learnerId);
    if (!learner) throw new UnauthorizedError();

    if (learner.funding_source !== "hosted" && learner.funding_source !== "byok") throw new AiDisabledError();

    const reservation: Reservation = {
      id: newId(),
      learnerId: input.learnerId,
      fundingSource: learner.funding_source,
      kind: input.kind,
      requestId: input.requestId,
      units: input.units,
      maxCostMicros: input.maxCostMicros,
      actualCostMicros: null,
      status: "reserved",
      createdAt: now.toISOString(),
      settledAt: null,
      role,
    };
    db.prepare(
      `INSERT INTO usage_reservations
         (id, learner_id, kind, request_id, units, max_cost_micros, status, created_at, funding_source, role)
       VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`,
    ).run(reservation.id, reservation.learnerId, reservation.kind, reservation.requestId,
      reservation.units, reservation.maxCostMicros, reservation.createdAt,
      reservation.fundingSource, role);
    return { ...reservation, replay: false };
  };
  try {
    return immediate(persist, deps.db ?? getDb());
  } catch (error) {
    if (error instanceof AiDisabledError) {
      logModelRequest({
        role: sanitizeModelRequestRole(role),
        client: deps.telemetry?.client ?? "unknown",
        sentences: deps.telemetry?.sentences ?? 0,
        provider: "-",
        model: "-",
        fallback: 0,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        status: "local_limit",
        retryAfterSeconds: null,
      });
    }
    throw error;
  }

}

// A reservation still 'reserved' after two minutes belongs to a call whose
// process died: nobody knows what the provider did, so it becomes 'unknown'.
// Only the label changes. A call that
// is somehow still running can still settle it.
function sweepStaleReservations(db: DatabaseSync, now: Date): void {
  db.prepare(
    "UPDATE usage_reservations SET status = 'unknown' WHERE status = 'reserved' AND created_at < ?",
  ).run(staleBefore(now));
}

interface UsageCost {
  reportedCostMicros?: number | null;
  costMicros?: number | null;
}

function settleReservation(
  reservationId: string,
  actualCostMicros: number,
  deps: BudgetDeps = {},
  trustedUsageCost = false,
): Reservation {
  if (!Number.isFinite(actualCostMicros) || actualCostMicros < 0) {
    throw new RangeError("actualCostMicros must be a non-negative number");
  }
  const cost = Math.ceil(actualCostMicros);
  if (!Number.isSafeInteger(cost)) {
    throw new RangeError("actualCostMicros must settle to a safe integer");
  }
  const now = deps.now ?? new Date();

  return immediate((db) => {
    const row = findReservation(db, reservationId);
    if (row.status === "settled") return toReservation(row);
    const reportedCost = Number(row.reported_cost_micros);
    const charged = reportedCost > 0
      ? reportedCost
      : trustedUsageCost && cost > 0
        ? cost
        : cost === 0 ? 0 : Number(row.max_cost_micros);
    db.prepare(
      `UPDATE usage_reservations
       SET status = 'settled', actual_cost_micros = ?, settled_at = ? WHERE id = ?`,
    ).run(charged, now.toISOString(), reservationId);
    return toReservation(findReservation(db, reservationId));
  }, deps.db ?? getDb());
}

// Direct callers cannot lower a reservation with an arbitrary estimate.
// A trusted normalized usage record can release the unused bound after a call.
export function settle(
  reservationId: string,
  actualCostMicros: number,
  deps: BudgetDeps = {},
): Reservation {
  return settleReservation(reservationId, actualCostMicros, deps);
}

export function settleFromUsage(
  reservationId: string,
  usage: UsageCost | null,
  deps: BudgetDeps = {},
): Reservation {
  const reported = usage?.reportedCostMicros;
  const normalized = usage?.costMicros;
  const cost = typeof reported === "number" && Number.isSafeInteger(reported) && reported > 0
    ? reported
    : typeof normalized === "number" && Number.isSafeInteger(normalized) && normalized > 0
      ? normalized
      : 0;
  return settleReservation(reservationId, cost, deps, true);
}

// Nothing was sent, or the provider refused the request: the known cost is zero
// and the reserved amount is free again. A charge the provider reported wins.
export function settleUnbilled(
  reservationId: string,
  reason: "not_sent" | "refused",
  deps: BudgetDeps = {},
): Reservation {
  return immediate((db) => {
    db.prepare(`UPDATE usage_reservations
      SET status = 'settled', actual_cost_micros = 0, settled_at = ?, unbilled = ?
      WHERE id = ? AND status <> 'settled' AND reported_cost_micros IS NULL`)
      .run((deps.now ?? new Date()).toISOString(), reason, reservationId);
    return toReservation(findReservation(db, reservationId));
  }, deps.db ?? getDb());
}

// Closes a call that failed, by what is known about it:
// - no request left this server, or the provider refused it: no charge;
// - an unusable answer was still billed: `billedCostMicros`, or the maximum;
// - anything else (a dropped connection, a server error) may have been billed,
//   so it keeps holding the maximum as an unknown outcome.
export function closeFailedCall(
  reservationId: string,
  error: unknown,
  deps: BudgetDeps = {},
  billedCostMicros?: number,
): Reservation {
  return immediate((db) => {
    const row = findReservation(db, reservationId);
    const inner = { ...deps, db };
    if (error instanceof ModelOutputError) {
      return settle(reservationId, billedCostMicros ?? Number(row.max_cost_micros), inner);
    }
    const sent = db.prepare("SELECT 1 FROM budget_dispatches WHERE reservation_id = ?").get(reservationId);
    if (!sent) return settleUnbilled(reservationId, "not_sent", inner);
    if (isRefusal(error)) return settleUnbilled(reservationId, "refused", inner);
    return markUnknown(reservationId, inner);
  }, deps.db ?? getDb());
}

// A client error is a refusal before any work. A timeout answer (408) and
// server errors say nothing about the work already done.
function isRefusal(error: unknown): boolean {
  // Own-key calls only: every saved route is resting, so no answer was made.
  if (error instanceof ModelProviderPausedError || error instanceof TaskModelUnavailableError) return true;
  return error instanceof ModelHttpError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

// Only the budget transport may call this after reading the provider response.
// The architecture check enforces that source boundary. A dispatch claim is
// required, and this write must commit before the response leaves the transport.
export function recordProviderReportedCost(
  reservationId: string,
  costMicros: number,
  deps: BudgetDeps = {},
): Reservation {
  assertInteger("reportedCostMicros", costMicros, 1);
  const db = deps.db ?? getDb();
  if (db.isTransaction) throw new Error("Provider cost requires a committed dispatch");
  return immediate((tx) => {
    const row = findReservation(tx, reservationId);
    if (!tx.prepare("SELECT 1 FROM budget_dispatches WHERE reservation_id = ?").get(reservationId)) {
      throw new Error("Provider cost requires a dispatch claim");
    }
    if (Number(row.reported_cost_micros) > 0) return toReservation(row);
    tx.prepare(`UPDATE usage_reservations SET reported_cost_micros = ?, actual_cost_micros = ?,
      status = 'settled', settled_at = ? WHERE id = ?`).run(
      costMicros, costMicros, (deps.now ?? new Date()).toISOString(), reservationId,
    );
    return toReservation(findReservation(tx, reservationId));
  }, db);
}

// The call's outcome is unknown (timeout, dropped connection): the provider
// may have done the work, so the reservation keeps counting at max_cost.
export function markUnknown(reservationId: string, deps: BudgetDeps = {}): Reservation {
  return immediate((db) => {
    const row = findReservation(db, reservationId);
    if (row.status === "reserved") {
      db.prepare("UPDATE usage_reservations SET status = 'unknown' WHERE id = ?").run(
        reservationId,
      );
      return toReservation(findReservation(db, reservationId));
    }
    return toReservation(row);
  }, deps.db ?? getDb());
}

// A text epoch invalidated this request before the transport admitted it.
// Preserve any reservation with a dispatch claim, even if its outcome is unknown.
export function releaseUndispatchedReservation(reservationId: string, db: DatabaseSync): boolean {
  return Number(db.prepare(`DELETE FROM usage_reservations
    WHERE id = ? AND status = 'reserved'
      AND NOT EXISTS (SELECT 1 FROM budget_dispatches WHERE reservation_id = ?)`)
    .run(reservationId, reservationId).changes) === 1;
}

// Kill switch: the AI_ENABLED env var AND the runtime `ai_enabled` setting
// must both allow calls. A missing setting means enabled.
export function isAiEnabled(deps: BudgetDeps = {}): boolean {
  return aiSwitchOn(deps.db ?? getDb(), deps.config ?? getConfig());
}

export function setAiEnabled(enabled: boolean, deps: BudgetDeps = {}): void {
  (deps.db ?? getDb())
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    )
    .run(AI_ENABLED_KEY, enabled ? "true" : "false");
}

// Both halves of the switch, for the command line.
export function readAiSwitch(deps: BudgetDeps = {}): { env: boolean; runtime: boolean } {
  return { env: (deps.config ?? getConfig()).aiEnabled, runtime: readRuntimeSwitch(deps.db ?? getDb()) };
}

function aiSwitchOn(db: DatabaseSync, config: AppConfig): boolean {
  return config.aiEnabled && readRuntimeSwitch(db);
}

function readRuntimeSwitch(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(AI_ENABLED_KEY);
  // Fail closed on an unreadable value; a missing row means the default (on).
  return row ? row.value === "true" : true;
}

function findReservation(db: DatabaseSync, id: string): Record<string, SQLOutputValue> {
  const row = db.prepare("SELECT * FROM usage_reservations WHERE id = ?").get(id);
  if (!row) throw new Error(`Unknown reservation ${id}`);
  return row;
}

function toReservation(row: Record<string, SQLOutputValue>): Reservation {
  const kind = row.kind as UsageKind;
  return {
    id: String(row.id),
    learnerId: String(row.learner_id),
    fundingSource: row.funding_source === "byok" ? "byok" : "hosted",
    kind,
    requestId: String(row.request_id),
    units: Number(row.units),
    maxCostMicros: Number(row.max_cost_micros),
    actualCostMicros: row.actual_cost_micros === null ? null : Number(row.actual_cost_micros),
    status: row.status as ReservationStatus,
    createdAt: String(row.created_at),
    settledAt: row.settled_at === null ? null : String(row.settled_at),
    role: String(row.role),
  };
}

function normalizeRole(role: string | undefined, kind: UsageKind): string {
  const trimmed = (role ?? kind).trim();
  const value = trimmed.length > 0 ? trimmed : kind;
  if (value.length > 64) throw new RangeError("role must be at most 64 characters");
  return value;
}

function assertInteger(name: string, value: number, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer >= ${min}`);
  }
}
