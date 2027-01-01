import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StatusLine } from "@/components/status-line";
import {
  STATUS_GOOD_NEWS_MS,
  PAUSE_BOTH_FAILED_RECHECK_MS,
  PAUSE_NO_FALLBACK_RECHECK_MS,
  STATUS_LINE_CSS,
  pauseHoldUntilMs,
  renderStatusLine,
  statusKeepsIconDot,
  statusLineFor,
  statusLineIsShort,
  type StatusProblem,
} from "@/shared/suggestions/ui/status-line";
import { El, installCardDom } from "./desktop-card-dom-shim";
import { windowStatus, badgeHasProblem } from "../desktop/src/status-view";
import { badgeAccessibleName, badgeTitle } from "@/shared/suggestions/view-model";
import { pillActionKind, pillCopiedStatus, pillStatus } from "../desktop/src/island-state";

const NOW = Date.UTC(2026, 11, 12, 18, 0, 0);

const ALL: StatusProblem[] = [
  { kind: "paused", retryAtMs: NOW + 3_600_000, fallbackConfigured: false },
  { kind: "paused", retryAtMs: NOW + 3_600_000, fallbackConfigured: true },
  { kind: "key_rejected", provider: "Groq" },
  { kind: "key_rejected" },
  { kind: "key_missing", provider: "OpenRouter" },
  { kind: "offline" },
  { kind: "not_checked" },
  { kind: "microphone" },
  { kind: "no_model" },
  { kind: "no_text_model", canChoose: true },
  { kind: "no_text_model", canChoose: false },
  { kind: "no_text_model", canChoose: false, onMac: true },
  { kind: "mac_model", reason: "Studio SSD is not connected." },
  { kind: "copy_failed" },
  { kind: "failed" },
  { kind: "signed_out" },
  { kind: "ai_off" },
  { kind: "check_failed" },
  { kind: "device_unavailable" },
  { kind: "copied" },
];

describe("the shared status line model", () => {
  it.each(ALL.map((problem, index) => [index, problem] as const))("problem %s is short, has at most one action and one reason sentence", (_i, problem) => {
    const line = statusLineFor(problem, NOW);
    expect(line).not.toBeNull();
    expect(statusLineIsShort(line!)).toBe(true);
    expect(line!.text.split(/\s+/u).length).toBeLessThanOrEqual(5);
    expect(line!.action === null || typeof line!.action.label === "string").toBe(true);
    // One sentence or two short ones at most; never a raw error.
    expect(line!.reason).not.toMatch(/\b(?:HTTP|status \d|stack|Error:)/u);
    expect(line!.reason.length).toBeLessThanOrEqual(120);
  });

  it("matches the approved page for the three provider states", () => {
    expect(statusLineFor({ kind: "paused", retryAtMs: NOW + 1000, fallbackConfigured: false }, NOW)).toMatchObject({
      severity: "warn", text: "AI asked to wait", action: { id: "fallback", label: "Set a fallback" },
    });
    expect(statusLineFor({ kind: "key_rejected", provider: "Groq" })).toMatchObject({
      severity: "error", text: "Groq key not working", action: { id: "update-key", label: "Update key" },
    });
    expect(statusLineFor({ kind: "offline" })).toMatchObject({
      severity: "warn", text: "Offline", action: { id: "retry", label: "Try again" },
    });
    expect(statusLineFor({ kind: "not_checked" })).toMatchObject({
      severity: "warn", text: "Not checked", action: { id: "retry", label: "Try again" },
    });
  });

  it("names the provider only when the name is short, and falls back to a plain line", () => {
    expect(statusLineFor({ kind: "key_rejected", provider: "A very long provider display name here" })?.text).toBe("Key not working");
    expect(statusLineFor({ kind: "key_rejected", provider: "" })?.text).toBe("Key not working");
  });

  it("offers Set a fallback only when none is set, and says nothing for a pause that ended", () => {
    expect(statusLineFor({ kind: "paused", retryAtMs: NOW + 1000, fallbackConfigured: true }, NOW)?.action).toBeNull();
    expect(statusLineFor({ kind: "paused", retryAtMs: NOW - 1, fallbackConfigured: false }, NOW)).toBeNull();
  });

  it("puts the resume time and the date behind the question mark", () => {
    const tomorrow = new Date(NOW + 30 * 3_600_000);
    const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(tomorrow);
    expect(statusLineFor({ kind: "paused", retryAtMs: tomorrow.getTime() }, NOW)?.reason).toContain(`${date} at`);
  });

  it("hides good news after four seconds and never keeps the icon dot for it", () => {
    const copied = statusLineFor({ kind: "copied" })!;
    expect(copied.autoHideMs).toBe(STATUS_GOOD_NEWS_MS);
    expect(STATUS_GOOD_NEWS_MS).toBe(4000);
    expect(statusKeepsIconDot(copied)).toBe(false);
    expect(statusKeepsIconDot(statusLineFor({ kind: "offline" }))).toBe(true);
    expect(statusKeepsIconDot(null)).toBe(false);
  });
});

describe("the shared status line drawing", () => {
  beforeEach(() => {
    installCardDom();
    vi.useRealTimers();
  });

  it("draws dot, text, one action and a question mark with the reason", () => {
    const actions: string[] = [];
    const node = renderStatusLine(statusLineFor({ kind: "offline" })!, { onAction: (id) => actions.push(id) }) as unknown as El;
    expect(node.getAttribute("role")).toBe("status");
    expect(node.getAttribute("data-severity")).toBe("warn");
    expect(node.queryAll(".st-dot").length).toBe(1);
    expect(node.queryAll(".st-text")[0]?.textContent).toBe("Offline");
    const button = node.queryAll(".st-action")[0];
    expect(button?.textContent).toBe("Try again");
    button?.listeners.get("click")?.();
    expect(actions).toEqual(["retry"]);
    const why = node.queryAll(".st-q")[0];
    expect(why?.textContent).toBe("?");
    expect(why?.getAttribute("title")).toMatch(/could not reach/u);
  });

  it("removes good news by itself after four seconds", () => {
    vi.useFakeTimers();
    const parent = new El("div");
    const node = renderStatusLine(statusLineFor({ kind: "copied" })!) as unknown as El;
    parent.append(node);
    expect(node.queryAll(".st-action").length).toBe(0);
    expect(node.queryAll(".st-q").length).toBe(0);
    vi.advanceTimersByTime(3999);
    expect(parent.children).toContain(node);
    vi.advanceTimersByTime(2);
    expect(parent.children).not.toContain(node);
    vi.useRealTimers();
  });

  it("ships its styles with the one suggestion stylesheet", async () => {
    const { SUGGESTION_UI_CSS } = await import("@/shared/suggestions/ui/styles");
    expect(SUGGESTION_UI_CSS).toContain(STATUS_LINE_CSS);
  });
});

describe("the practice answer screen line", () => {
  it("renders Not checked with Try again and the reason behind the question mark", () => {
    const html = renderToStaticMarkup(createElement(StatusLine, { problem: { kind: "not_checked" } }));
    expect(html).toContain("Not checked");
    expect(html).toContain("Try again");
    expect(html).toContain('class="st-q"');
    expect(html).toContain("not counted");
  });
});

describe("the Mac windows map their view model to the line", () => {
  it("shows a lasting problem first, then the pause", () => {
    const paused = { providerPauseUntil: NOW + 1000, providerPauseFallbackConfigured: false };
    expect(windowStatus(paused, NOW)?.text).toBe("AI asked to wait");
    const both = { ...paused, problem: { kind: "key_rejected" as const, provider: "Groq" } };
    expect(windowStatus(both, NOW)?.text).toBe("Groq key not working");
    expect(windowStatus({ problem: { kind: "offline" as const } }, NOW)?.text).toBe("Offline");
  });

  it("says why the model on this Mac does not answer and where to look", () => {
    const line = windowStatus({ problem: { kind: "mac_model", reason: "Studio SSD is not connected." } }, NOW)!;
    expect(line).toMatchObject({
      text: "Model not available", reason: "Studio SSD is not connected. Spelling and basic grammar checks still work.", severity: "warn",
    });
    expect(line.action).toEqual({ id: "open-models", label: "Open Models" });
  });

  it("gives the badge the same words, so a calm badge is not read as no mistakes", () => {
    const line = windowStatus({ providerPauseUntil: NOW + 1000, providerPauseFallbackConfigured: false }, NOW)!;
    expect(badgeTitle(line)).toBe(`AI asked to wait. ${line.reason}`);
    expect(badgeAccessibleName({ mistakes: 2, hints: 0 }, line)).toBe(`Open gloss writing suggestions, 2 corrections. AI asked to wait. ${line.reason}`);
    expect([badgeTitle(), badgeAccessibleName({ mistakes: 0, hints: 0 })]).toEqual(["Open gloss writing suggestions", "Open gloss writing suggestions"]);
  });

  it("keeps the badge dot while a pause or a problem lasts and drops it after", () => {
    expect(badgeHasProblem({ providerPauseUntil: NOW + 1000 }, NOW)).toBe(true);
    expect(badgeHasProblem({ providerPauseUntil: NOW - 1 }, NOW)).toBe(false);
    expect(badgeHasProblem({ problem: { kind: "offline" } }, NOW)).toBe(true);
    expect(badgeHasProblem({ problem: null }, NOW)).toBe(false);
  });
});

describe("the dictation pill maps raw text to one safe line", () => {
  it.each([
    ["Microphone permission is denied", "Microphone off", "microphone"],
    ["The microphone is off for gloss.", "Microphone off", "microphone"],
    ["Add the provider key in gloss Settings, Providers.", "Key not working", "settings-page"],
    ["Choose a model in gloss Settings, Models.", "No model chosen", "settings-page"],
    ["Can't reach gloss. Quit it and open it again.", "Offline", "retry"],
    ["The clipboard is not available.", "Not copied", null],
    ["Something odd happened", "Didn't finish", "retry"],
  ] as const)("%s", (raw, text, kind) => {
    const status = pillStatus(raw);
    expect(status.line.text).toBe(text);
    expect(pillActionKind(status.line.action?.id, status.page)).toBe(kind);
    expect(status.line.text).not.toContain(raw);
  });

  it("shows Copied for four seconds with the paste hint behind the question mark", () => {
    const line = pillCopiedStatus();
    expect(line.text).toBe("Copied");
    expect(line.autoHideMs).toBe(4000);
    expect(line.reason).toContain("⌘V");
  });
});

describe("pause hold", () => {
  it("asks again within a minute without a fallback and within three minutes once both models refused", () => {
    const retryAt = NOW + 5 * 3_600_000;
    expect(pauseHoldUntilMs(retryAt, false, NOW)).toBe(NOW + PAUSE_NO_FALLBACK_RECHECK_MS);
    expect(pauseHoldUntilMs(retryAt, null, NOW)).toBe(NOW + PAUSE_NO_FALLBACK_RECHECK_MS);
    expect(pauseHoldUntilMs(retryAt, true, NOW)).toBe(NOW + PAUSE_BOTH_FAILED_RECHECK_MS);
    expect(PAUSE_BOTH_FAILED_RECHECK_MS).toBeLessThanOrEqual(5 * 60_000);
    // Never later than the server's own deadline.
    expect(pauseHoldUntilMs(NOW + 5000, false, NOW)).toBe(NOW + 5000);
    expect(pauseHoldUntilMs(NOW + 5000, true, NOW)).toBe(NOW + 5000);
  });

  it("says in plain words that both models asked to wait", () => {
    const line = statusLineFor({ kind: "paused", retryAtMs: NOW + 3_600_000, fallbackConfigured: true }, NOW);
    expect(line).toMatchObject({ severity: "warn", text: "AI asked to wait", action: null });
    expect(line?.reason).toMatch(/^AI checks resume by .+ Your model and its fallback both asked to wait\. Spelling and grammar checks still work\.$/);
  });
});
