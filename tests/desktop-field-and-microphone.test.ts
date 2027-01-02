import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (file: string) => readFileSync(`desktop/src-tauri/src/${file}`, "utf8");

/** The body of a Rust function, up to the brace that closes it. */
function body(text: string, start: string): string {
  const at = text.indexOf(start);
  expect(at, `${start} is gone`).toBeGreaterThan(-1);
  const open = text.indexOf("{", at);
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    if (text[index] === "}" && --depth === 0) return text.slice(open, index);
  }
  throw new Error(`${start} never ends`);
}

describe("the gray text of an empty field on the Mac", () => {
  // The rules themselves are tested in field_hint.rs. Here: the watcher, the
  // shortcut and the read before a fix is written all follow them.
  it.each(["unsafe fn read_field(", "pub fn reread_field(", "unsafe fn read_element("])("%s leaves it out", (reader) => {
    expect(body(source("platform/macos.rs"), reader)).toContain("without_hint(");
  });
});

describe("a dictation and the microphone permission", () => {
  const dictation = source("dictation.rs");

  it("asks for the answer of macOS before anything shows time", () => {
    const start = body(dictation, "\nfn start(");
    expect(start).toContain("Start::Record => start_recording(app, generation)");
    expect(start).toContain("Start::Refuse => refuse(app, generation)");
    expect(start).not.toMatch(/publish|Activity::|EarlyAudio/u);
    expect(body(dictation, "fn wait_for_answer(")).not.toMatch(/island::|Activity::|EarlyAudio/u);
  });

  it("opens no microphone on the press itself without access", () => {
    const press = body(dictation, "pub fn on_press_with_chord(");
    expect(press).toContain("microphone_gate::start(state.platform.microphone()) == Start::Record");
    expect(press).toMatch(/\.filter\(\|_\| allowed && session\.saved_take\.is_none\(\)\)[\s\S]*?EarlyAudio::open/u);
  });

  it("ends a refused one with the line the pill knows and tells General", () => {
    const refuse = body(dictation, "fn refuse(");
    expect(refuse).toContain("runtime::MICROPHONE_OFF");
    expect(refuse).toContain("Activity::Idle");
    expect(refuse).toContain("microphone_access_changed(app)");
    expect(source("dictation/runtime.rs")).toContain('MICROPHONE_OFF: &str = "The microphone is off for gloss."');
  });

  it("notices access given or taken away in System Settings", () => {
    expect(body(source("lib.rs"), "fn start_accessibility_monitor(")).toContain("dictation::microphone_access_changed(&handle)");
    expect(body(source("audio.rs"), "\nfn record_stream(").match(/if refused\(\)/gu)).toHaveLength(2);
  });
});
