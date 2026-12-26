import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { accessScreen, type FirstRunView, type StepPart } from "../desktop/src/first-run-view";
import { applyFix, markedParts, TRY_DONE, TRY_HINT, TRY_TEXT } from "../desktop/src/first-try";
import { checkLocalText } from "../desktop/src/local-checker";
import type { Suggestion } from "../src/shared/contracts";
import { El, installDocument } from "./helpers/fake-dom";

const NEW_MAC: FirstRunView = { access: "missing", perApp: true, section: "System & App Protection Override" };
const OLD_MAC: FirstRunView = { access: "missing", perApp: false, section: "Accessibility" };
const words = (parts: StepPart[]) => parts.map((part) => (typeof part === "string" ? part : part.name)).join("");
const steps = (view: FirstRunView) => accessScreen(view)?.steps.map((step) => words(step.parts));

describe("The access steps", () => {
  it("ask for all apps at once, in the words macOS 27.3 uses", () => {
    expect(steps(NEW_MAC)).toEqual([
      "Click + and choose gloss",
      "Click Override System Protections",
      "Click OK on each line, then enter your password",
    ]);
    expect(accessScreen(NEW_MAC)?.steps[1].why).toBe("With Choose Apps, the dictation key and pasting may not work.");
  });

  it("take access to a few apps back before they ask for all", () => {
    expect(accessScreen({ ...NEW_MAC, access: "partial" })?.title).toBe("Let gloss work in all your apps");
    expect(steps({ ...NEW_MAC, access: "partial" })).toEqual([
      "Select gloss and click \u2212",
      "Click + and choose gloss again",
      "Click Override System Protections",
      "Click OK on each line, then enter your password",
    ]);
  });

  it("are one step on a macOS with a single switch", () => {
    expect(steps(OLD_MAC)).toEqual(["Turn on gloss in the list"]);
    expect(accessScreen(OLD_MAC)?.note).not.toContain("password.");
  });

  it("are over with full access", () => {
    expect(accessScreen({ ...NEW_MAC, access: "granted" })).toBeNull();
    expect(accessScreen({ ...OLD_MAC, access: "notRequired" })).toBeNull();
  });

  it("explain the question calmly and promise only what the code does", () => {
    const note = accessScreen(NEW_MAC)!.note;
    expect(note).toContain("macOS asks this about any app that works inside other apps");
    expect(note).toContain("only macOS sees your password");
    expect(note).toContain("does not read password fields or record your screen");
    expect(note.split(/\s+/u).length).toBeLessThanOrEqual(40);
    // The promises, in the code that keeps them.
    const rust = (name: string) => readFileSync(`desktop/src-tauri/src/${name}.rs`, "utf8");
    expect(rust("platform/privacy_gate")).toContain("AXSecureTextField");
    for (const name of ["platform/macos", "platform/window_list", "platform/overlay", "windows"]) {
      expect(rust(name)).not.toMatch(/CGWindowListCreateImage|CGDisplayCreateImage|ScreenCaptureKit|SCStream|SCScreenshot/u);
    }
  });
});

describe("The field to try gloss", () => {
  it("holds one mistake that the offline check finds, and its fix leaves none", async () => {
    const found = await checkLocalText(TRY_TEXT);
    expect(found.map(({ original, replacement }) => [original, replacement])).toEqual([["go", "goes"]]);
    const fixed = applyFix(TRY_TEXT, found[0]);
    expect(fixed).toBe("He goes to school every day.");
    expect(await checkLocalText(fixed)).toEqual([]);
  }, 60_000);

  it("draws the lines under the words themselves", () => {
    const at = (id: string, start: number, end: number) => ({ id, start, end }) as Suggestion;
    expect(markedParts("He go to school.", [at("a", 3, 5)])).toEqual([{ text: "He " }, { text: "go", id: "a" }, { text: " to school." }]);
    // An answer about a longer text draws nothing it cannot place.
    expect(markedParts("He", [at("a", 3, 5)])).toEqual([{ text: "He" }]);
  });
});

class Page extends El {
  className = "";
  value = "";
  innerHTML = "";
  style: Record<string, string> = {};
  focus(): void { /* nothing to focus */ }
  getBoundingClientRect() { return { left: 0, top: 0, bottom: 0, width: 400 }; }
  getClientRects() { return []; }
}

describe("The window", () => {
  let elements: Map<string, Page>;
  let events: Map<string, (payload: unknown) => void>;
  let calls: string[];
  let loginItem: string;
  let accepts: boolean;
  let state: FirstRunView;
  let worker: { asked: Array<{ id: number; text: string }>; stopped: number; answer: ((data: unknown) => void) | null };

  async function open(view: FirstRunView, failing = false) {
    state = view;
    vi.doMock("../desktop/src/bridge", () => ({
      byId: (id: string) => {
        if (!elements.has(id)) elements.set(id, Object.assign(new Page("div"), { hidden: true }));
        return elements.get(id);
      },
      errorMessage: String,
      invoke: async (command: string, args?: { enabled?: boolean }) => {
        calls.push(command);
        if (command === "login_item_state") return loginItem;
        if (command === "set_open_at_login") return accepts ? (loginItem = args?.enabled ? "on" : "off") : loginItem;
        if (failing && command === "open_accessibility_settings") throw "no";
        return command === "first_run_state" ? state : undefined;
      },
      listen: async (event: string, handler: (payload: unknown) => void) => void events.set(event, handler),
    }));
    await import("../desktop/src/first-run");
    await vi.waitFor(() => expect(calls).toContain("first_run_state"));
    await Promise.resolve();
  }

  beforeEach(() => {
    vi.resetModules();
    installDocument();
    (globalThis.document as unknown as { createElement: unknown }).createElement = (tag: string) => new Page(tag);
    (globalThis.document as unknown as { addEventListener: unknown }).addEventListener = () => undefined;
    elements = new Map();
    events = new Map();
    calls = [];
    loginItem = "off";
    accepts = true;
    vi.stubGlobal("window", { addEventListener: () => undefined });
    worker = { asked: [], stopped: 0, answer: null };
    vi.stubGlobal("Worker", class {
      set onmessage(handler: (event: { data: unknown }) => void) { worker.answer = (data) => handler({ data }); }
      postMessage(message: { id: number; text: string }) { worker.asked.push(message); }
      terminate() { worker.stopped += 1; }
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock("../desktop/src/bridge");
    delete (globalThis as Record<string, unknown>).document;
  });

  const el = (id: string) => elements.get(id)!;

  it("moves on to the field by itself when access arrives, and shows the mistake", async () => {
    await open(NEW_MAC);
    expect(el("access").hidden).toBe(false);
    expect(el("access-steps").childElementCount).toBe(3);
    expect(worker.asked).toHaveLength(0);

    events.get("first-run")!({ ...NEW_MAC, access: "granted" });
    expect(el("access").hidden).toBe(true);
    expect(el("ready").hidden).toBe(false);
    expect(el("try-field").value).toBe(TRY_TEXT);
    // Something happens at once: the badge turns while the check loads.
    expect(el("try-badge").hidden).toBe(false);
    expect(el("try-badge").getAttribute("data-state")).toBe("checking");

    const [{ id, text }] = worker.asked;
    const suggestion = { id: "x", source: "local", category: "error", start: 3, end: 5, original: "go", replacement: "goes", reason: "" };
    worker.answer!({ id, text, suggestions: [suggestion], ok: true });
    expect(el("try-badge").queryAll(".gs-badge-num")[0].textContent).toBe("1");
    expect(el("try-marks").queryAll("mark").map((mark) => mark.textContent)).toEqual(["go"]);
    expect(el("try-hint").textContent).toBe(TRY_HINT);
    // The same access again must not start the field over.
    events.get("first-run")!({ ...NEW_MAC, access: "granted" });
    expect(worker.asked).toHaveLength(1);

    worker.answer!({ id, text, suggestions: [], ok: true });
    expect(el("try-hint").textContent).toBe(TRY_DONE);
  });

  it("offers to add a key only while none is set up, and opens Providers", async () => {
    await open({ ...NEW_MAC, access: "granted" });
    expect(el("ready-add-key").hidden).toBe(true);
    // The keys are read after the window opened.
    events.get("first-run")!({ ...NEW_MAC, access: "granted", needsKey: true });
    expect(el("ready-add-key").hidden).toBe(false);
    expect(worker.asked).toHaveLength(1);

    el("ready-add-key").fire("click");
    await vi.waitFor(() => expect(calls.slice(-2)).toEqual(["open_settings_page", "first_run_close"]));
    events.get("first-run")!({ ...NEW_MAC, access: "granted", needsKey: false });
    expect(el("ready-add-key").hidden).toBe(true);
  });

  it("offers to open at login once gloss is ready, off until the person turns it on", async () => {
    await open(NEW_MAC);
    expect(calls).not.toContain("login_item_state");
    events.get("first-run")!({ ...NEW_MAC, access: "granted" });
    const input = el("open-at-login") as unknown as Page & { checked: boolean };
    await vi.waitFor(() => expect(el("login-row").hidden).toBe(false));
    expect(input.checked).toBe(false);
    expect(calls).not.toContain("set_open_at_login");

    input.checked = true;
    input.fire("change");
    await vi.waitFor(() => expect(loginItem).toBe("on"));
    expect(el("login-problem").hidden).toBe(true);
  });

  it("goes back to off and says so when macOS does not accept it", async () => {
    accepts = false;
    await open({ ...NEW_MAC, access: "granted" });
    const input = el("open-at-login") as unknown as Page & { checked: boolean };
    await vi.waitFor(() => expect(el("login-row").hidden).toBe(false));
    input.checked = true;
    input.fire("change");
    await vi.waitFor(() => expect(el("login-problem").innerHTML).toContain("Not saved"));
    expect(input.checked).toBe(false);
  });

  it("has no such row on a Mac that cannot do it", async () => {
    loginItem = "unavailable";
    await open({ ...NEW_MAC, access: "granted" });
    await vi.waitFor(() => expect(calls).toContain("login_item_state"));
    await Promise.resolve();
    expect(el("login-row").hidden).toBe(true);
  });

  it("says when the check cannot run instead of showing a clean text", async () => {
    await open({ ...NEW_MAC, access: "granted" });
    worker.answer!({ ...worker.asked[0], suggestions: [], ok: false });
    expect(el("try-problem").hidden).toBe(false);
    expect(el("try-problem").textContent).toContain("Device checks off");
    expect(el("try-badge").hidden).toBe(true);
    expect(el("try-hint").textContent).toBe("");
  });

  it("follows access that is taken away again", async () => {
    await open({ ...NEW_MAC, access: "partial" });
    expect(el("access-steps").childElementCount).toBe(4);
    events.get("first-run")!(NEW_MAC);
    expect(el("access-steps").childElementCount).toBe(3);
    events.get("first-run")!({ ...NEW_MAC, access: "granted" });
    events.get("first-run")!(NEW_MAC);
    expect(el("ready").hidden).toBe(true);
    expect(worker.stopped).toBe(1);
  });

  it("opens the settings from its one button, waits visibly, and closes from the other", async () => {
    await open(NEW_MAC);
    el("open-access").fire("click");
    await vi.waitFor(() => expect(el("access-waiting").hidden).toBe(false));
    expect(calls).toContain("open_accessibility_settings");
    el("access-later").fire("click");
    expect(calls).toContain("first_run_close");
  });

  it("names the section when System Settings did not open", async () => {
    await open(NEW_MAC, true);
    el("open-access").fire("click");
    await vi.waitFor(() => expect(el("access-problem").hidden).toBe(false));
    expect(el("access-problem").innerHTML).toContain("Settings did not open");
    expect(el("access-problem").innerHTML).toContain("System &amp; App Protection Override");
    expect(el("access-waiting").hidden).toBe(true);
  });
});

describe("The window's files", () => {
  const html = readFileSync("desktop/first-run.html", "utf8");
  const config = JSON.parse(readFileSync("desktop/src-tauri/tauri.conf.json", "utf8"));

  it("exists only while it is needed", () => {
    const window = config.app.windows.find((entry: { label: string }) => entry.label === "first-run");
    expect(window).toMatchObject({ url: "first-run.html", create: false, visible: false });
    expect(readFileSync("desktop/vite.config.js", "utf8")).toContain('"first-run": page("first-run")');
  });

  it("shows the round mark with no frame around it", () => {
    expect(html.match(/src="\/brand\/logo\.svg"/g)).toHaveLength(2);
    const logo = /\.settings\.first-run \.first-logo \{([^}]*)\}/u.exec(readFileSync("desktop/src/first-run.css", "utf8"))![1];
    expect(logo).not.toMatch(/border|background|outline|shadow|padding/u);
  });
});

describe("The card about a blocked app", () => {
  it("comes only from the check shortcut", () => {
    const uses = ["accessibility", "check", "lib", "tray", "windows", "dictation", "auto_check/runtime"]
      .filter((name) => readFileSync(`desktop/src-tauri/src/${name}.rs`, "utf8").includes("blocked_title("));
    expect(uses).toEqual(["accessibility", "check"]);
    const check = readFileSync("desktop/src-tauri/src/check.rs", "utf8");
    expect(check.match(/blocked_title\(/g)).toHaveLength(1);
    // Before anything is read or copied from the app.
    const run = check.slice(check.indexOf("\nfn run("));
    expect(run.indexOf("blocked_title(")).toBeLessThan(run.indexOf("selection::capture("));
  });

  it("has a title, no empty line under it, and one word on the button", () => {
    const panel = readFileSync("desktop/src/panel.ts", "utf8");
    expect(panel).toContain('grantAccessibility: "Allow"');
    expect(panel).toContain('...(detail ? [element("p", undefined, detail)] : [])');
  });
});
