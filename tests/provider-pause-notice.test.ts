import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProviderPauseNotice } from "@/features/editor/provider-pause-notice";

describe("provider pause notice", () => {
  it.each([
    ["dictation", "gloss://settings/models-dictation-fallback", "Dictation tab, Fallback field"],
    ["writing", "gloss://settings/models-writing-fallback", "Writing tab, Fallback field"],
    ["practice", "gloss://settings/models-practice-fallback", "Practice tab, Fallback field"],
    ["unknown", "gloss://settings/models-writing-fallback", "Writing tab, Fallback field"],
  ])("links the %s pause to its Fallback field", (task, target, label) => {
    const html = renderToStaticMarkup(createElement(ProviderPauseNotice, {
      pause: { retryAt: Date.now() + 60_000, task, fallbackConfigured: false } as never,
    }));
    expect(html).toContain('class="st-line is-bare"');
    expect(html).toContain('<span class="st-text">AI asked to wait</span>');
    expect(html).not.toContain("bg-caution");
    expect(html).toContain(`href="${target}"`);
    expect(html).toContain(`aria-label="Set a fallback in Settings, ${label}"`);
    expect(html).toContain("Set a fallback");

    const configured = renderToStaticMarkup(createElement(ProviderPauseNotice, {
      pause: { retryAt: Date.now() + 60_000, task: "writing", fallbackConfigured: true },
    }));
    expect(configured).toContain("AI asked to wait");
    expect(configured).not.toContain("Set a fallback");
  });
});
