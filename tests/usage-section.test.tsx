import { describe, expect, it } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";
import { UsageSummaryView } from "@/features/settings/usage-section";
import type { AiUsageView } from "@/shared/ai-settings";

const ROW = { provider: "groq", providerName: "Groq", costMicros: 1000, requests: 12, priceUnknown: false, unpricedRequests: 0 };

function html(view: AiUsageView): string {
  return renderToString(React.createElement(UsageSummaryView, { view }))
    .replace(/<[^>]+>/g, "");
}

describe("web usage section", () => {
  it("shows requests and the answered-from-memory count with the sentences unit", () => {
    const out = html({ month: "2026-11", rows: [ROW], answeredFromMemory: 1234 });
    expect(out).toContain("Usage");
    expect(out).toContain("November 2026");
    expect(out).toContain("12 requests");
    expect(out).toContain("Answered from memory 1,234 sentences");
  });

  it("omits the memory line for a legacy view without the field", () => {
    const out = html({ month: "2026-11", rows: [ROW] });
    expect(out).not.toContain("Answered from memory");
  });

  it("shows the memory line in a memory-only month with no provider rows", () => {
    const out = html({ month: "2026-11", rows: [], answeredFromMemory: 1 });
    expect(out).toContain("0 requests");
    expect(out).toContain("Answered from memory 1 sentence");
  });
});
