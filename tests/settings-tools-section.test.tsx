import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ToolsSection } from "@/features/settings/tools-section";
import type { MeResponse } from "@/shared/contracts";

const state: { session: MeResponse | null } = { session: null };
vi.mock("@/features/api/use-access", () => ({ useAccess: () => ({ session: state.session }) }));

const base = {
  learner: { id: "l1", displayName: "You", translationLanguage: null },
  accessMode: "byok",
  keySource: "server",
  aiEnabled: true,
  quotas: {},
} as unknown as MeResponse;

const render = (session: MeResponse | null) => {
  state.session = session;
  return renderToStaticMarkup(createElement(ToolsSection));
};

describe("Settings tools invitation", () => {
  it("does not offer the Mac download inside the Mac app (localDesktop signal)", () => {
    const html = render({ ...base, localDesktop: true });
    expect(html).toContain("You are using the Mac app right now.");
    expect(html).not.toContain("Download for Mac");
    expect(html).toContain("Add to Chrome");
  });

  it("does not offer the extension again after it has recorded a check", () => {
    const html = render({ ...base, extensionUsed: true });
    expect(html).toContain("Your extension has checked writing for this workspace.");
    expect(html).not.toContain("Add to Chrome");
    expect(html).toContain("Download for Mac");
  });

  it("keeps both download links and makes no missing-tool claim without a signal", () => {
    const html = render({ ...base });
    expect(html).toContain("Download for Mac");
    expect(html).toContain("Add to Chrome");
    expect(html).not.toMatch(/not installed|isn't installed|missing/i);
  });
});
