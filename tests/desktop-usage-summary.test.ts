import { describe, expect, it } from "vitest";
import { renderUsage, usageSummary } from "../desktop/src/ai-view";
import { buildUsageView } from "../src/server/models/screen";
import { recordModelUsage } from "../src/server/usage/counter";
import type { AiUsageTaskRow, AiUsageView } from "../src/shared/ai-settings";
import { createByokSession } from "../src/server/auth/byok";
import { createTempDb } from "./server/helpers/db";

const provider = { provider: "groq", providerName: "Groq", costMicros: 0, requests: 1, priceUnknown: false, unpricedRequests: 0 };

function task(name: AiUsageTaskRow["task"], costMicros: number, unpricedRequests: number | null = 0): AiUsageTaskRow {
  return { task: name, costMicros, requests: 10, priceUnknown: unpricedRequests !== 0, unpricedRequests };
}
function month(...tasks: AiUsageTaskRow[]): AiUsageView {
  return { month: "2026-12", rows: [provider], tasks };
}
const lines = (view: AiUsageView) => usageSummary(view).tasks.map((row) => row.cost);
const amount = (text: string) => Math.round(Number(/\$(\d+\.\d\d)/.exec(text)?.[1] ?? 0) * 100);

describe("Usage: the month in one figure and one line per task", () => {
  it("says the sum when every request had a price", () => {
    const view = month(task("dictation", 420_000), task("writing", 310_000), task("practice", 1_230_000));
    expect(usageSummary(view)).toEqual({ total: "$1.96", unpriced: null, tasks: [
      { name: "Dictation", cost: "$0.42" }, { name: "Writing", cost: "$0.31" }, { name: "Practice", cost: "$1.23" },
    ] });
  });

  it("says At least when some requests had no price, and how many", () => {
    const view = month(task("dictation", 420_000), task("writing", 310_000, 5), task("practice", 1_230_000));
    expect(usageSummary(view)).toMatchObject({ total: "At least $1.96", unpriced: "5 requests had no price and are not counted." });
    expect(lines(view)).toEqual(["$0.42", "at least $0.31", "$1.23"]);
    expect(usageSummary(month(task("writing", 310_000, 1))).unpriced).toBe("1 request had no price and is not counted.");
    expect(usageSummary(month(task("writing", 310_000, null))).unpriced).toBe("Some requests had no price and are not counted.");
  });

  it("never shows a missing price as zero", () => {
    const nothing = month(task("dictation", 0, 3), task("writing", 0, null));
    expect(usageSummary(nothing).total).toBe("Unknown");
    expect(lines(nothing)).toEqual(["Unknown", "Unknown", "Not used"]);
    const unpriced = { ...provider, priceUnknown: true, unpricedRequests: 3 };
    expect(renderUsage({ ...nothing, rows: [unpriced] })).not.toContain("$0.00");
    // A model on the person's own computer really costs nothing.
    expect(usageSummary(month(task("writing", 0))).total).toBe("$0.00");
    // A cost below a cent is not zero either.
    expect(usageSummary(month(task("writing", 900)))).toMatchObject({ total: "<$0.01", tasks: [{}, { cost: "<$0.01" }, {}] });
  });

  it("adds up to the cent, whatever the fractions, and never overstates a lower bound", () => {
    let seed = 7;
    const next = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
    for (let round = 0; round < 500; round++) {
      const costs = [next(90_000), next(90_000), next(2_000_000)];
      for (const unpriced of [0, 2]) {
        const view = month(task("dictation", costs[0]!), task("writing", costs[1]!, unpriced), task("practice", costs[2]!));
        const total = usageSummary(view).total;
        if (total === "Unknown" || total === "<$0.01") continue;
        const sum = lines(view).reduce((all, cost) => all + (cost === "<$0.01" ? 0 : amount(cost)), 0);
        if (sum > 0) expect(amount(total), `${costs} ${unpriced}`).toBe(sum);
        if (unpriced) expect(amount(total) * 10_000).toBeLessThanOrEqual(costs[0]! + costs[1]! + costs[2]!);
      }
    }
  });

  it("still gives the figure for an engine that sends no tasks", () => {
    const view: AiUsageView = { month: "2026-12", rows: [{ ...provider, costMicros: 500_000 },
      { ...provider, provider: "x", costMicros: null, priceUnknown: true, unpricedRequests: null }] };
    expect(usageSummary(view)).toMatchObject({ total: "At least $0.50", tasks: [] });
  });

  it("the engine adds the month up by task, and the sums agree with the providers", () => {
    const temp = createTempDb();
    try {
      const learnerId = createByokSession({ db: temp.db }).learner.id;
      const now = new Date("2026-12-18T12:00:00.000Z");
      const usage = (costMicros: number | null) => ({
        inputTokens: 10, cacheReadTokens: 0, outputTokens: 5, totalOutputTokens: 5, reasoningTokens: 0, audioSeconds: null,
        costMicros, costSource: "provider", priceStatus: costMicros === null ? "unknown" : "known",
      }) as never;
      const add = (name: "dictation" | "writing" | "practice", providerId: string, cost: number | null, at = now) =>
        recordModelUsage({ learnerId, provider: providerId, task: name, model: "m", usage: usage(cost), now: at, db: temp.db });
      add("dictation", "groq", 20_000);
      add("dictation", "soniox", 400_000);
      add("writing", "groq", 310_000);
      add("writing", "openrouter", null);
      add("writing", "groq", 990_000, new Date("2026-11-30T12:00:00.000Z"));
      const view = buildUsageView(learnerId, now, temp.db);
      expect(view.tasks).toEqual([
        { task: "dictation", costMicros: 420_000, requests: 2, priceUnknown: false, unpricedRequests: 0 },
        { task: "writing", costMicros: 310_000, requests: 2, priceUnknown: true, unpricedRequests: 1 },
      ]);
      expect(view.rows.reduce((sum, row) => sum + (row.costMicros ?? 0), 0)).toBe(730_000);
      expect(usageSummary(view)).toMatchObject({ total: "At least $0.73", tasks: [{ cost: "$0.42" }, { cost: "at least $0.31" }, { cost: "Not used" }] });
      // A total that an old version lost is a missing price, not zero.
      temp.db.prepare("UPDATE model_usage_daily SET cost_micros = NULL, unpriced_requests = NULL, price_unknown = 1 WHERE task = 'dictation'").run();
      expect(buildUsageView(learnerId, now, temp.db).tasks![0]).toMatchObject({ costMicros: 0, priceUnknown: true, unpricedRequests: null });
    } finally {
      temp.cleanup();
    }
  });
});
