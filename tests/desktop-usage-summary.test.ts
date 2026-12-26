import { describe, expect, it } from "vitest";
import { renderUsage, usageDetails, usageSummary } from "../desktop/src/ai-view";
import { buildUsageView } from "../src/server/models/screen";
import { saveProviderKey } from "../src/server/models/key-store";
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
const lines = (view: AiUsageView) => usageSummary(view).tasks.map((row) => `${row.name} ${row.cost}`);
const cents = (text: string) => Math.round(Number(/\$([\d,]+\.\d\d)/.exec(text)?.[1]?.replaceAll(",", "") ?? 0) * 100);
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/\s+/g, " ").trim();

describe("Usage: the month in one figure and what it is made of", () => {
  it("says only the sum when every request had a price, the dearest task first", () => {
    const view = month(task("dictation", 420_000), task("writing", 310_000), task("practice", 1_230_000));
    expect(usageSummary(view)).toMatchObject({ total: "$1.96", missing: null });
    expect(lines(view)).toEqual(["Practice $1.23", "Dictation $0.42", "Writing $0.31"]);
    expect(renderUsage(view)).not.toContain("without a price");
  });

  it("says once that the sum is incomplete, and nowhere else", () => {
    const view = month(task("dictation", 420_000), task("writing", 310_000, 5), task("practice", 1_230_000));
    expect(usageSummary(view)).toMatchObject({ total: "$1.96", missing: "At least. 5 of 30 requests came without a price." });
    expect(renderUsage(view).match(/at least|unknown/gi)).toEqual(["At least"]);
    expect(usageSummary(month(task("writing", 310_000, 1))).missing).toBe("At least. 1 of 10 requests came without a price.");
    expect(usageSummary(month(task("writing", 310_000, null))).missing).toBe("At least. Some requests came without a price.");
  });

  it("never shows a missing price as zero", () => {
    const nothing = month(task("dictation", 0, 10), task("writing", 0, 10));
    expect(usageSummary(nothing)).toMatchObject({ total: "Unknown", missing: "20 of 20 requests came without a price." });
    expect(lines(nothing)).toEqual(["Writing Unknown", "Dictation Unknown"]);
    const html = renderUsage({ ...nothing, rows: [{ ...provider, priceUnknown: true, unpricedRequests: 20 }] });
    expect(html).not.toContain("$0.00");
    // Without a known sum there is nothing to take a share of.
    expect(html).not.toContain("usage-bar");
    // A model on the person's own computer really costs nothing.
    expect(usageSummary(month(task("writing", 0)))).toMatchObject({ total: "$0.00", missing: null });
    // A cost below a cent is not zero either, and "at least less than" is not said.
    expect(usageSummary(month(task("writing", 900)))).toMatchObject({ total: "<$0.01", tasks: [{ cost: "<$0.01" }] });
    expect(usageSummary(month(task("writing", 900, 2)))).toMatchObject({ total: "<$0.01", missing: "2 of 10 requests came without a price." });
  });

  it("adds up to the cent for tasks and for providers, and never overstates a lower bound", () => {
    let seed = 7;
    const next = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
    for (let round = 0; round < 500; round++) {
      const costs = [next(90_000), next(90_000), next(2_000_000)];
      const known = costs[0]! + costs[1]! + costs[2]!;
      for (const unpriced of [0, 2]) {
        const view: AiUsageView = {
          ...month(task("dictation", costs[0]!), task("writing", costs[1]!, unpriced), task("practice", costs[2]!)),
          rows: [{ ...provider, costMicros: costs[0]! + costs[1]!, priceUnknown: unpriced > 0, unpricedRequests: unpriced },
            { ...provider, provider: "vercel", costMicros: costs[2]! }],
        };
        const summary = usageSummary(view);
        for (const part of [summary.tasks, summary.providers]) {
          const sum = part.reduce((all, line) => all + (line.cost === "<$0.01" ? 0 : cents(line.cost)), 0);
          expect(summary.total === "<$0.01" ? 0 : cents(summary.total), `${costs} ${unpriced}`).toBe(sum);
          expect(part.reduce((all, line) => all + (line.share ?? 0), 0)).toBeCloseTo(1);
        }
        if (unpriced && summary.total !== "<$0.01") expect(cents(summary.total) * 10_000).toBeLessThanOrEqual(known);
      }
    }
  });

  it("names the count beside the task and groups thousands", () => {
    const view = month({ ...task("writing", 1_234_000_000), requests: 3371 }, { ...task("dictation", 900), requests: 1 }, { ...task("practice", 0), requests: 0 });
    const text = visible(renderUsage(view));
    expect(text).toContain("Writing 3,371 requests $1,234.00");
    expect(text).toContain("Dictation 1 dictation <$0.01");
    expect(text).not.toContain("Practice");
  });

  it("draws the share as a bar a screen reader skips, and none beside Unknown", () => {
    const html = renderUsage(month(task("writing", 750_000), task("practice", 250_000), task("dictation", 0, 10)));
    expect([...html.matchAll(/class="fill"[^>]*x2="([\d.]+)%"/g)].map((match) => match[1])).toEqual(["75.00", "25.00"]);
    expect(html.match(/<svg class="usage-bar"[^>]*aria-hidden="true"/g)).toHaveLength(2);
  });

  it("names who is paid and for what, and leaves out requests without a provider", () => {
    const html = renderUsage({ ...month(task("writing", 1_400_000, 4)), rows: [
      { ...provider, provider: "openrouter", providerName: "OpenRouter", costMicros: 270_000, tasks: ["writing"] },
      { ...provider, costMicros: 1_130_000, tasks: ["practice", "writing"] },
      { ...provider, provider: "meta", providerName: "Meta", costMicros: null, priceUnknown: true, unpricedRequests: null },
      { ...provider, provider: "unknown", providerName: "Unknown provider", priceUnknown: true, unpricedRequests: 1 }] });
    expect(visible(html)).toContain("Who you pay Groq Writing, Practice $1.13 OpenRouter Writing $0.27 Meta Unknown Copy details");
    expect(html).not.toContain("Unknown provider");
    expect(html).not.toMatch(/<table|<details/);
    const past = renderUsage({ month: "2026-12", rows: [{ ...provider, provider: "unknown", providerName: "Unknown provider", priceUnknown: true, unpricedRequests: 1 }] });
    expect(past).not.toContain("Who you pay");
  });

  it("still gives the figure for an engine that sends no tasks", () => {
    const view: AiUsageView = { month: "2026-12", rows: [{ ...provider, costMicros: 500_000 },
      { ...provider, provider: "x", costMicros: null, priceUnknown: true, unpricedRequests: null }] };
    expect(usageSummary(view)).toMatchObject({ total: "$0.50", missing: "At least. Some requests came without a price.", tasks: [] });
    expect(renderUsage(view)).not.toContain("usage-tasks");
    expect(renderUsage(view)).not.toContain("usage-doing");
    expect(usageDetails(view, null)).toContain("Groq: $0.50, 1 request");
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
      expect(view.rows.map((row) => [row.provider, row.tasks])).toEqual([
        ["groq", ["dictation", "writing"]], ["openrouter", ["writing"]], ["soniox", ["dictation"]]]);
      expect(usageSummary(view)).toMatchObject({ total: "$0.73", missing: "At least. 1 of 4 requests came without a price." });
      expect(lines(view)).toEqual(["Dictation $0.42", "Writing $0.31"]);
      // A total that an old version lost is a missing price, not zero.
      temp.db.prepare("UPDATE model_usage_daily SET cost_micros = NULL, unpriced_requests = NULL, price_unknown = 1 WHERE task = 'dictation'").run();
      expect(buildUsageView(learnerId, now, temp.db).tasks![0]).toMatchObject({ costMicros: 0, priceUnknown: true, unpricedRequests: null });
    } finally {
      temp.cleanup();
    }
  });

  it("calls the person's own server by the name they gave it, but does not copy that name", () => {
    const temp = createTempDb();
    try {
      const learnerId = createByokSession({ db: temp.db }).learner.id;
      const now = new Date("2026-12-18T12:00:00.000Z");
      recordModelUsage({ learnerId, provider: "custom", task: "writing", model: "m", usage: null, now, db: temp.db });
      expect(buildUsageView(learnerId, now, temp.db).rows[0]!.providerName).toBe("OpenAI-compatible");
      saveProviderKey(learnerId, "custom", "example", { label: "Studio in the attic", address: "https://models.example.com/v1" },
        { db: temp.db, secret: Buffer.alloc(32, 7) });
      const view = buildUsageView(learnerId, now, temp.db);
      expect(renderUsage(view)).toContain("Studio in the attic");
      expect(usageDetails(view, null)).toContain("OpenAI-compatible: Unknown, 1 request, 1 without a price (Writing)");
      expect(usageDetails(view, null)).not.toContain("attic");
    } finally {
      temp.cleanup();
    }
  });
});
