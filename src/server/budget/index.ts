// Pay-before-you-call budget accounting. Hosted model calls have three limits:
// a per-learner daily quota by kind, one daily spend ceiling for
// the whole instance, and one all-time (period) hosted spend ceiling with an
// owner funding expiry. A reservation is made before the call (reserve) and
// closed after it (settle, or markUnknown when the outcome is lost). Daily
// limits use the UTC day; the period total never resets and survives restarts
// because it is always recomputed from the ledger rows.
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { QuotaKind } from "@/shared/contracts";
import {
  getConfig,
  quotaLimits,
  QuotaProfileNameSchema,
  type AppConfig,
  type QuotaProfileName,
} from "../config";
import { getDb, immediate } from "../db";
import type { ServerDeps } from "../deps";
import {
  AiDisabledError,
  BudgetExhaustedError,
  QuotaExceededError,
  UnauthorizedError,
} from "../errors";
import { newId } from "../ids";
import { staleBefore } from "../stale";
import type { FundingSource } from "../models/access";
import { ModelHttpError, ModelOutputError, ModelProviderPausedError, TaskModelUnavailableError } from "../models/errors";
import { logModelRequest, sanitizeModelRequestRole, type ModelRequestTelemetry } from "../usage/request-telemetry";
import { queueSpendAlertCheck } from "./alerts";
import { isEmbeddedLocalLearner } from "../auth/embedded-local-state";

export const DEFAULT_PERIOD_BUDGET_MICROS = 25_000_000;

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
  kind: QuotaKind;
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
  kind: QuotaKind;
  requestId: string;
  // Operations for proofread/detect/evaluate, whole seconds for asrSeconds.
  units: number;
  // Upper bound on the call's cost in micro-dollars.
  maxCostMicros: number;
  // Model role for spend grouping. Defaults to kind.
  role?: string;
}

const AI_ENABLED_KEY = "ai_enabled";

// [start, end) of the UTC day containing `now`, as ISO strings.
export function utcDayBounds(now: Date): { start: string; end: string } {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return { start: new Date(start).toISOString(), end: new Date(start + 86_400_000).toISOString() };
}

export function reserve(input: ReserveInput, deps: BudgetDeps = {}): ReserveResult {
  assertInteger("units", input.units, 1);
  assertInteger("maxCostMicros", input.maxCostMicros, 0);
  if (!input.requestId) throw new TypeError("requestId is required");

  const config = deps.config ?? getConfig();
  const now = deps.now ?? new Date();
  const role = normalizeRole(input.role, input.kind);

  let alert: { db: DatabaseSync; spent: number; dailySpent: number } | null = null;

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
      .prepare("SELECT quota_profile, funding_source FROM learners WHERE id = ? AND deleted_at IS NULL")
      .get(input.learnerId);
    if (!learner) throw new UnauthorizedError();

    const { start, end } = utcDayBounds(now);
    if (learner.funding_source !== "hosted" && learner.funding_source !== "byok") throw new AiDisabledError();
    const hosted = learner.funding_source === "hosted";
    if (hosted && !isEmbeddedLocalLearner(input.learnerId, db, config)) {
      const limit = quotaLimits(QuotaProfileNameSchema.parse(learner.quota_profile))[input.kind];
      const used = unitsUsed(db, input.learnerId, input.kind, start, end);
      if (safeAdd(used, input.units) > limit) throw new QuotaExceededError(input.kind, used, limit);
    }
    // Owner funding expiry and all-time period cap apply to hosted only.
    // BYOK callers pay their own provider and bypass dollar ceilings.
    const periodCeiling = readPeriodCeiling(config);
    const untilMs = readFundedUntilMs(config);
    if (hosted && now.getTime() >= untilMs) throw new BudgetExhaustedError();

    const dailySpent = spentMicros(db, start, end);
    if (hosted && safeAdd(dailySpent, input.maxCostMicros) > config.dailyBudgetMicros) {
      throw new BudgetExhaustedError();
    }
    if (hosted) {
      const periodSpent = periodSpentMicros(db);
      if (safeAdd(periodSpent, input.maxCostMicros) > periodCeiling) {
        throw new BudgetExhaustedError();
      }
    }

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
    if (hosted) {
      // Recompute inside the same transaction so the alert sees the new total
      // without a second read after commit.
      alert = {
        db,
        spent: safeAdd(periodSpentMicros(db), 0),
        dailySpent: safeAdd(spentMicros(db, start, end), 0),
      };
    }
    return { ...reservation, replay: false };
  };
  let result: ReserveResult;
  try {
    result = immediate(persist, deps.db ?? getDb());
  } catch (error) {
    if (error instanceof AiDisabledError || error instanceof QuotaExceededError || error instanceof BudgetExhaustedError) {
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

  // Network never happens inside the transaction: the claim and the POST run
  // later on the microtask queue, after commit.
  if (alert && !result.replay) {
    const { db: alertDb, spent, dailySpent } = alert;
    const cfg = config;
    const at = now;
    queueMicrotask(() => {
      try {
        queueSpendAlertCheck(alertDb, at, cfg, { periodSpent: spent, dailySpent });
      } catch {
        // Alerts never break reservations; webhook details stay out of errors.
      }
    });
  }
  return result;
}

// A reservation still 'reserved' after two minutes belongs to a call whose
// process died: nobody knows what the provider did, so it becomes 'unknown'.
// Its max cost keeps counting either way; only the label changes. A call that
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
    if (trustedUsageCost && row.funding_source === "hosted" && charged > Number(row.max_cost_micros)) {
      setAiEnabled(false, { db });
    }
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
  const result = immediate((tx) => {
    const row = findReservation(tx, reservationId);
    if (!tx.prepare("SELECT 1 FROM budget_dispatches WHERE reservation_id = ?").get(reservationId)) {
      throw new Error("Provider cost requires a dispatch claim");
    }
    if (Number(row.reported_cost_micros) > 0) return toReservation(row);
    tx.prepare(`UPDATE usage_reservations SET reported_cost_micros = ?, actual_cost_micros = ?,
      status = 'settled', settled_at = ? WHERE id = ?`).run(
      costMicros, costMicros, (deps.now ?? new Date()).toISOString(), reservationId,
    );
    // An invoice outside the validated bound invalidates the price assumption.
    // Keep the real charge and stop further calls until the operator investigates.
    if (row.funding_source === "hosted" && costMicros > Number(row.max_cost_micros)) {
      setAiEnabled(false, { db: tx });
    }
    return toReservation(findReservation(tx, reservationId));
  }, db);
  const config = deps.config ?? getConfig();
  if (config.spendAlertTelegram) queueMicrotask(() => {
    try {
      const now = deps.now ?? new Date();
      const status = getBudgetStatus({ db, now, config });
      queueSpendAlertCheck(db, now, config, { dailySpent: status.spentMicros, periodSpent: status.periodSpentMicros });
    } catch { /* Alerts cannot change a recorded charge. */ }
  });
  return result;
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

export interface BudgetStatus {
  // Both halves of the kill switch, and their combination.
  envSwitchOn: boolean;
  runtimeSwitchOn: boolean;
  switchOn: boolean;
  ceilingMicros: number;
  // Settled actual cost plus the max cost of open and unknown reservations.
  // A settled zero counts as max unless the call is known to be unbilled.
  spentMicros: number;
  // The part of spentMicros that is not a known charge: open calls and calls
  // with an unknown outcome, held at their maximum so the ceiling stays safe.
  heldMicros: number;
  ceilingReached: boolean;
  // Kill switch on and the ceiling not reached: what /api/me reports.
  aiAvailable: boolean;
  // All-time hosted charged spend (never resets) and its ceiling.
  periodSpentMicros: number;
  periodHeldMicros: number;
  periodCeilingMicros: number;
  // True when now is at or past ownerFundedUntil: hosted calls are refused.
  expired: boolean;
}

export function getBudgetStatus(deps: BudgetDeps = {}): BudgetStatus {
  const db = deps.db ?? getDb();
  const config = deps.config ?? getConfig();
  const now = deps.now ?? new Date();
  const { start, end } = utcDayBounds(now);
  const runtimeSwitchOn = readRuntimeSwitch(db);
  const switchOn = config.aiEnabled && runtimeSwitchOn;
  const spent = spentMicros(db, start, end);
  const periodSpent = periodSpentMicros(db);
  const periodCeiling = readPeriodCeiling(config);
  const expired = now.getTime() >= readFundedUntilMs(config);
  const ceilingReached = spent >= config.dailyBudgetMicros || periodSpent >= periodCeiling || expired;
  return {
    envSwitchOn: config.aiEnabled,
    runtimeSwitchOn,
    switchOn,
    ceilingMicros: config.dailyBudgetMicros,
    spentMicros: spent,
    heldMicros: sumCharges(db, HELD_CHARGE, start, end),
    ceilingReached,
    aiAvailable: switchOn && !ceilingReached,
    periodSpentMicros: periodSpent,
    periodHeldMicros: sumCharges(db, HELD_CHARGE),
    periodCeilingMicros: periodCeiling,
    expired,
  };
}

export function getQuotaUsage(
  learner: { id: string; quotaProfile: QuotaProfileName },
  deps: BudgetDeps = {},
): Record<QuotaKind, { used: number; limit: number; unlimited?: boolean }> {
  const db = deps.db ?? getDb();
  const { start, end } = utcDayBounds(deps.now ?? new Date());
  // Read persisted funding rather than a potentially stale caller's profile.
  const funding = db.prepare("SELECT funding_source FROM learners WHERE id = ? AND deleted_at IS NULL").get(learner.id);
  if (funding?.funding_source === "byok") {
    // Keep numeric fields parseable by existing clients; unlimited is authoritative.
    const unlimited = () => ({ used: 0, limit: Number.MAX_SAFE_INTEGER, unlimited: true });
    return { proofread: unlimited(), detect: unlimited(), evaluate: unlimited(), practice: unlimited(), asrSeconds: unlimited() };
  }
  if (isEmbeddedLocalLearner(learner.id, db, deps.config ?? getConfig())) {
    const unlimited = () => ({ used: 0, limit: Number.MAX_SAFE_INTEGER, unlimited: true });
    return { proofread: unlimited(), detect: unlimited(), evaluate: unlimited(), practice: unlimited(), asrSeconds: unlimited() };
  }
  const limits = quotaLimits(learner.quotaProfile);
  return {
    proofread: {
      used: unitsUsed(db, learner.id, "proofread", start, end),
      limit: limits.proofread,
    },
    detect: {
      used: unitsUsed(db, learner.id, "detect", start, end),
      limit: limits.detect,
    },
    evaluate: {
      used: unitsUsed(db, learner.id, "evaluate", start, end),
      limit: limits.evaluate,
    },
    practice: {
      used: unitsUsed(db, learner.id, "practice", start, end),
      limit: limits.practice,
    },
    asrSeconds: {
      used: unitsUsed(db, learner.id, "asrSeconds", start, end),
      limit: limits.asrSeconds,
    },
  };
}

function aiSwitchOn(db: DatabaseSync, config: AppConfig): boolean {
  return config.aiEnabled && readRuntimeSwitch(db);
}

function readRuntimeSwitch(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(AI_ENABLED_KEY);
  // Fail closed on an unreadable value; a missing row means the default (on).
  return row ? row.value === "true" : true;
}

function unitsUsed(
  db: DatabaseSync,
  learnerId: string,
  kind: QuotaKind,
  start: string,
  end: string,
): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(units), 0) AS used FROM usage_reservations
       WHERE learner_id = ? AND kind = ? AND created_at >= ? AND created_at < ?
         AND funding_source = (SELECT funding_source FROM learners WHERE id = ?)`,
    )
    .get(learnerId, kind, start, end, learnerId);
  return Number(row?.used ?? 0);
}

// Hosted spend charged today. One row's charge: `recordProviderReportedCost`
// writes the provider cost to both actual_cost_micros and
// reported_cost_micros; the second is the source of truth, so the first must
// not be added a second time. Only a provider report or a call known to be
// unbilled lowers a charge; an untrusted actual of 0 (or missing) and every open or unknown row count max.
export const ROW_CHARGE = `CASE
  WHEN reported_cost_micros > 0 THEN reported_cost_micros
  WHEN status = 'settled' AND unbilled IS NOT NULL THEN 0
  WHEN status = 'settled' AND COALESCE(actual_cost_micros, 0) = max_cost_micros THEN max_cost_micros
  WHEN status = 'settled' AND COALESCE(actual_cost_micros, 0) > 0 THEN COALESCE(actual_cost_micros, 0)
  ELSE max_cost_micros END`;

// The part of ROW_CHARGE nobody confirmed.
const HELD_CHARGE = `CASE
  WHEN reported_cost_micros > 0 OR unbilled IS NOT NULL THEN 0
  WHEN status = 'settled' AND COALESCE(actual_cost_micros, 0) > 0 THEN 0
  ELSE max_cost_micros END`;

// Without a day the sum is all-time and unfiltered by date: prior rows always
// count, so the total survives restarts and UTC day rollovers.
function sumCharges(db: DatabaseSync, charge: string, start?: string, end?: string): number {
  const query = `SELECT COALESCE(SUM(${charge}), 0) AS total FROM usage_reservations WHERE funding_source = 'hosted'`;
  const row = start !== undefined && end !== undefined
    ? db.prepare(`${query} AND created_at >= ? AND created_at < ?`).get(start, end)
    : db.prepare(query).get();
  const total = Number(row?.total ?? 0);
  if (!Number.isSafeInteger(total)) throw new RangeError("spend total is not a safe integer");
  return total;
}

const spentMicros = (db: DatabaseSync, start: string, end: string) => sumCharges(db, ROW_CHARGE, start, end);
const periodSpentMicros = (db: DatabaseSync) => sumCharges(db, ROW_CHARGE);

function findReservation(db: DatabaseSync, id: string): Record<string, SQLOutputValue> {
  const row = db.prepare("SELECT * FROM usage_reservations WHERE id = ?").get(id);
  if (!row) throw new Error(`Unknown reservation ${id}`);
  return row;
}

function toReservation(row: Record<string, SQLOutputValue>): Reservation {
  const kind = row.kind as QuotaKind;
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

function normalizeRole(role: string | undefined, kind: QuotaKind): string {
  const trimmed = (role ?? kind).trim();
  const value = trimmed.length > 0 ? trimmed : kind;
  if (value.length > 64) throw new RangeError("role must be at most 64 characters");
  return value;
}

export function readPeriodCeiling(config: AppConfig): number {
  const raw = config.periodBudgetMicros;
  if (raw === undefined) return DEFAULT_PERIOD_BUDGET_MICROS;
  if (!Number.isSafeInteger(raw) || (raw as number) < 0) {
    throw new RangeError("periodBudgetMicros must be a safe integer >= 0");
  }
  return raw as number;
}

export function readFundedUntilMs(config: AppConfig): number {
  const raw = config.ownerFundedUntil;
  if (raw === undefined) return Number.POSITIVE_INFINITY;
  const text = raw;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new RangeError("ownerFundedUntil must be a valid ISO date string");
  return ms;
}

export function readSpendAlertTelegram(config: AppConfig): { botToken: string; chatId: string } | undefined {
  const target = config.spendAlertTelegram;
  if (!target) return undefined;
  const botToken = target.botToken?.trim();
  const chatId = target.chatId?.trim();
  if (!botToken || !chatId) return undefined;
  return { botToken, chatId };
}

function safeAdd(a: number, b: number): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) {
    throw new RangeError("budget arithmetic needs safe integers");
  }
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new RangeError("budget sum exceeds safe integers");
  return sum;
}

function assertInteger(name: string, value: number, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer >= ${min}`);
  }
}
