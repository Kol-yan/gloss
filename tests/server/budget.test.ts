import { spawn } from "node:child_process";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeFailedCall,
  isAiEnabled,
  markUnknown,
  readAiSwitch,
  recordProviderReportedCost,
  reserve,
  setAiEnabled,
  settle,
  type ReserveInput,
} from "@/server/budget";
import { openDatabase } from "@/server/db";
import { AiDisabledError, RateLimitedError } from "@/server/errors";
import { ModelHttpError, ModelOutputError, ModelTimeoutError } from "@/server/models/errors";
import { createTempDb, insertLearner, testConfig, type TempDb } from "./helpers/db";

let temp: TempDb;
beforeEach(() => {
  temp = createTempDb();
});
afterEach(() => temp.cleanup());

const T0 = new Date("2026-11-02T10:00:00.000Z");
const later = (ms: number) => new Date(T0.getTime() + ms);
const config = testConfig();

function input(learnerId: string, requestId: string, over: Partial<ReserveInput> = {}): ReserveInput {
  return { learnerId, kind: "proofread", requestId, units: 1, maxCostMicros: 1000, ...over };
}

const deps = (over: Record<string, unknown> = {}) => ({ db: temp.db, now: T0, config, ...over });
const rows = (db = temp.db) => Number(db.prepare("SELECT COUNT(*) AS n FROM usage_reservations").get()?.n);

function dispatch(id: string) {
  temp.db.prepare("INSERT INTO budget_dispatches (reservation_id, dispatched_at) VALUES (?, ?)").run(id, T0.toISOString());
}

describe("reserve", () => {
  it("answers the same (learner, kind, requestId) with the first reservation", () => {
    const learner = insertLearner(temp.db);
    const first = reserve(input(learner, "req-1", { maxCostMicros: 300_000 }), deps());
    const again = reserve(input(learner, "req-1", { maxCostMicros: 300_000 }), deps());
    expect(first.replay).toBe(false);
    expect(again).toMatchObject({ replay: true, id: first.id });
    expect(rows()).toBe(1);
  });

  it("keeps requestIds separate per kind and per learner", () => {
    const a = insertLearner(temp.db);
    const b = insertLearner(temp.db);
    expect(reserve(input(a, "same"), deps()).replay).toBe(false);
    expect(reserve(input(a, "same", { kind: "detect" }), deps()).replay).toBe(false);
    expect(reserve(input(a, "same", { kind: "evaluate" }), deps()).replay).toBe(false);
    expect(reserve(input(b, "same"), deps()).replay).toBe(false);
  });

  it("makes one reservation per request when processes race for the same file", async () => {
    const learner = insertLearner(temp.db);
    // No open connection left: the workers race to open (and reuse) the file.
    temp.db.close();
    const worker = path.resolve("tests/server/helpers/reserve-worker.ts");
    const run = () =>
      new Promise<{ made: number; replayed: number }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["--import", "tsx", worker, temp.path, learner, "40", T0.toISOString()],
          { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.stderr.on("data", (chunk) => (err += chunk));
        child.on("close", (code) =>
          code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`worker exited ${code}: ${err}`)),
        );
      });

    const results = await Promise.all([run(), run(), run()]);
    expect(results.reduce((sum, result) => sum + result.made, 0)).toBe(40);
    expect(results.reduce((sum, result) => sum + result.replayed, 0)).toBe(80);
    const check = openDatabase(temp.path);
    try {
      expect(rows(check)).toBe(40);
    } finally {
      check.close();
    }
  }, 60_000);

  it("stops nobody for the number of calls or their cost in a day", () => {
    const learner = insertLearner(temp.db);
    for (let i = 0; i < 300; i++) reserve(input(learner, `call-${i}`, { maxCostMicros: 1_000_000 }), deps());
    expect(rows()).toBe(300);
  });

  it("keeps the role of a call, or its kind when none is given", () => {
    const learner = insertLearner(temp.db);
    expect(reserve(input(learner, "r-1"), deps()).role).toBe("proofread");
    const named = reserve(input(learner, "r-2", { role: "practice_pool" }), deps());
    expect(temp.db.prepare("SELECT role FROM usage_reservations WHERE id = ?").get(named.id)?.role).toBe("practice_pool");
  });

  it("validates its input", () => {
    const learner = insertLearner(temp.db);
    expect(() => reserve(input(learner, "v", { units: 0 }), deps())).toThrow(RangeError);
    expect(() => reserve(input(learner, "v", { units: 1.5 }), deps())).toThrow(RangeError);
    expect(() => reserve(input(learner, "v", { maxCostMicros: -1 }), deps())).toThrow(RangeError);
    expect(() => reserve(input(learner, "v", { role: "x".repeat(65) }), deps())).toThrow(RangeError);
    expect(() => reserve(input(learner, ""), deps())).toThrow(TypeError);
    expect(() => settle("missing", 1, deps())).toThrow(/Unknown reservation/);
    expect(() => settle(learner, Number.NaN, deps())).toThrow(RangeError);
    expect(() => settle(learner, Number.POSITIVE_INFINITY, deps())).toThrow(RangeError);
  });

  it("rejects an unknown or deleted learner", () => {
    expect(() => reserve(input("ghost", "g"), deps())).toThrowError(
      expect.objectContaining({ name: "UnauthorizedError" }),
    );
    const learner = insertLearner(temp.db);
    temp.db.prepare("UPDATE learners SET deleted_at = ? WHERE id = ?").run(T0.toISOString(), learner);
    expect(() => reserve(input(learner, "g"), deps())).toThrowError(
      expect.objectContaining({ name: "UnauthorizedError" }),
    );
  });
});

describe("the cost of a finished call", () => {
  const made = (maxCostMicros = 5000) => reserve(input(insertLearner(temp.db), crypto.randomUUID(), { maxCostMicros }), deps());

  it("is the provider's own number, recorded once", () => {
    const r = made(600_000);
    dispatch(r.id);
    expect(recordProviderReportedCost(r.id, 12_346, deps())).toMatchObject({
      status: "settled", actualCostMicros: 12_346, settledAt: T0.toISOString(),
    });
    expect(settle(r.id, 999_999, deps()).actualCostMicros).toBe(12_346);
    expect(settle(r.id, 0, deps()).actualCostMicros).toBe(12_346);
    expect(markUnknown(r.id, deps()).status).toBe("settled");
  });

  it("keeps a bill above the expected most and goes on", () => {
    const r = made();
    dispatch(r.id);
    expect(recordProviderReportedCost(r.id, 6000, deps()).actualCostMicros).toBe(6000);
    expect(isAiEnabled(deps())).toBe(true);
  });

  it("needs a request that was sent", () => {
    expect(() => recordProviderReportedCost(made().id, 1, deps())).toThrow(/dispatch/);
  });

  it("is the most it may cost when the caller only guesses", () => {
    expect(settle(made().id, 1, deps()).actualCostMicros).toBe(5000);
  });

  it("can still be recorded after the outcome was lost", () => {
    const r = made();
    dispatch(r.id);
    expect(markUnknown(r.id, deps())).toMatchObject({ status: "unknown", actualCostMicros: null });
    expect(recordProviderReportedCost(r.id, 1200, deps())).toMatchObject({ status: "settled", actualCostMicros: 1200 });
  });
});

describe("failed calls", () => {
  function failed(error: Error, sent = true) {
    const r = reserve(input(insertLearner(temp.db), crypto.randomUUID(), { maxCostMicros: 5000 }), deps());
    if (sent) dispatch(r.id);
    return closeFailedCall(r.id, error, deps());
  }

  it.each([400, 401, 402, 404, 422, 429])("cost nothing when the provider refused with %i", (code) => {
    expect(failed(new ModelHttpError(code, 1))).toMatchObject({ status: "settled", actualCostMicros: 0 });
  });

  it("cost nothing when no request left", () => {
    expect(failed(new RateLimitedError(), false)).toMatchObject({ status: "settled", actualCostMicros: 0 });
  });

  it.each([
    ["a dropped connection", new ModelTimeoutError("network", 1)],
    ["a timeout answer", new ModelHttpError(408, 1)],
    ["a server error", new ModelHttpError(503, 1)],
  ])("have an unknown cost after %s", (_name, error) => {
    expect(failed(error)).toMatchObject({ status: "unknown", actualCostMicros: null });
  });

  it("cost the most when the answer was unusable", () => {
    expect(failed(new ModelOutputError("invalid_output", null, 1))).toMatchObject({ status: "settled", actualCostMicros: 5000 });
  });

  it("do not erase a cost the provider already reported", () => {
    const r = reserve(input(insertLearner(temp.db), "paid", { maxCostMicros: 5000 }), deps());
    dispatch(r.id);
    recordProviderReportedCost(r.id, 1200, deps());
    expect(closeFailedCall(r.id, new ModelHttpError(400, 1), deps()).actualCostMicros).toBe(1200);
  });
});

describe("abandoned reservations", () => {
  it("become unknown after two minutes", () => {
    const learner = insertLearner(temp.db);
    const stuck = reserve(input(learner, "stuck"), deps());
    const fresh = reserve(input(learner, "fresh"), deps({ now: later(60_000) }));
    const status = (id: string) =>
      (temp.db.prepare("SELECT status FROM usage_reservations WHERE id = ?").get(id) as { status: string }).status;

    // The next reservation, 2 minutes and 1 ms later, sweeps the old one only.
    reserve(input(learner, "later"), deps({ now: later(120_001) }));
    expect(status(stuck.id)).toBe("unknown");
    expect(status(fresh.id)).toBe("reserved");

    // Exactly two minutes is not yet stale.
    reserve(input(learner, "edge"), deps({ now: later(180_000) }));
    expect(status(fresh.id)).toBe("reserved");

    // A call that is somehow still running can still settle its reservation.
    expect(settle(stuck.id, 10_000, deps()).status).toBe("settled");
  });
});

describe("kill switch", () => {
  it("blocks reservations when AI_ENABLED is false", () => {
    const learner = insertLearner(temp.db);
    const off = testConfig({ AI_ENABLED: "false" });
    expect(() => reserve(input(learner, "k1"), deps({ config: off }))).toThrow(AiDisabledError);
    expect(isAiEnabled(deps({ config: off }))).toBe(false);
    expect(readAiSwitch(deps({ config: off }))).toEqual({ env: false, runtime: true });
    expect(rows()).toBe(0);
  });

  it("blocks reservations when the runtime setting is off and resumes when it is on", () => {
    const learner = insertLearner(temp.db);
    expect(isAiEnabled(deps())).toBe(true);
    setAiEnabled(false, deps());
    expect(isAiEnabled(deps())).toBe(false);
    expect(() => reserve(input(learner, "k2"), deps())).toThrow(AiDisabledError);
    expect(readAiSwitch(deps())).toEqual({ env: true, runtime: false });
    setAiEnabled(true, deps());
    expect(reserve(input(learner, "k2"), deps()).replay).toBe(false);
  });

  it("fails closed on an unreadable setting value", () => {
    temp.db.prepare("INSERT INTO settings (key, value) VALUES ('ai_enabled', 'banana')").run();
    expect(isAiEnabled(deps())).toBe(false);
  });
});
