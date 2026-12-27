import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

class FakeElement {
  readonly attributes: Record<string, string> = {};
  parentElement: FakeElement | null = null;
  isConnected = true;
  isContentEditable = false;
  className = "";
  constructor(readonly tagName: string) {}
  getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
  matches(selector: string): boolean {
    if (selector.startsWith(".")) return this.className.split(/\s+/).includes(selector.slice(1));
    return false;
  }
  closest(selector: string): FakeElement | null {
    if (selector === '[data-gloss="off"]' && this.attributes["data-gloss"] === "off") return this;
    let parent = this.parentElement;
    while (parent) {
      if (selector === '[data-gloss="off"]' && parent.attributes["data-gloss"] === "off") return parent;
      parent = parent.parentElement;
    }
    return null;
  }
  getRootNode(): { host: null } { return { host: null }; }
}

class FakeInput extends FakeElement {
  value = "";
  readOnly = false;
  disabled = false;
  constructor() { super("INPUT"); }
}

class FakeTextarea extends FakeElement {
  value = "";
  readOnly = false;
  disabled = false;
  constructor() { super("TEXTAREA"); }
}

type Snapshot = {
  rawText: string;
  text: string;
  map: { normalizedToRaw: (number | null)[]; rawToNormalized: (number | null)[] };
};
type Fields = {
  resolve(target: unknown): { element: FakeElement; kind: string; adapter: object } | null;
  snapshot(field: unknown): Snapshot | null;
  unsupportedEditorIn(target: unknown): { name: string; element: FakeElement } | null;
  apply(field: unknown, snapshot: unknown, range: { start: number; end: number; original: string; replacement: string }): Promise<{ ok: boolean; reason?: string }>;
};

function createFields() {
  const document = { body: new FakeElement("BODY"), getSelection: () => null };
  const context: Record<string, unknown> = {
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextarea,
    document,
  };
  for (const file of ["field-policy.js", "field-registry.js", "adapters/plain.js", "adapters/contenteditable.js"]) {
    runInNewContext(readFileSync(`extension/content/${file}`, "utf8"), context);
  }
  return context.glossFields as Fields;
}

describe("field adapters", () => {
  it("maps NFC and CRLF snapshots between raw and normalized UTF-16 boundaries", () => {
    const fields = createFields();
    const input = new FakeTextarea();
    input.value = "Cafe\u0301\r\nWriting";
    const field = fields.resolve(input);
    expect(field?.kind).toBe("textarea");
    const snapshot = fields.snapshot(field) as Snapshot;

    expect(snapshot.rawText).toBe("Cafe\u0301\r\nWriting");
    expect(snapshot.text).toBe("Café\nWriting");
    expect(snapshot.map.normalizedToRaw[4]).toBe(5);
    expect(snapshot.map.normalizedToRaw[5]).toBe(7);
    expect(snapshot.map.rawToNormalized[4]).toBeNull();
    expect(snapshot.map.rawToNormalized[6]).toBeNull();
  });

  it("maps every line of a long text the same way, with and without joined characters", () => {
    const fields = createFields();
    const input = new FakeTextarea();
    const woman = "\u{1F469}\u{1F3FD}\u200D\u{1F4BB}";
    input.value = `Plain line\r\nCafe\u0301 ${woman} here\nLast \u2019line\u2019`;
    const snapshot = fields.snapshot(fields.resolve(input)) as Snapshot;
    expect(snapshot.text).toBe(`Plain line\nCaf\u00e9 ${woman} here\nLast \u2019line\u2019`);
    for (const word of ["Plain", "line\n", "here", "Last"]) {
      const at = snapshot.text.indexOf(word);
      const [start, end] = [snapshot.map.normalizedToRaw[at]!, snapshot.map.normalizedToRaw[at + word.length]!];
      expect(input.value.slice(start, end).replace("\r\n", "\n")).toBe(word);
      expect(snapshot.map.rawToNormalized[start]).toBe(at);
    }
    // Inside the joined character there is no place to cut.
    expect(snapshot.map.normalizedToRaw[snapshot.text.indexOf(woman) + 2]).toBeNull();
  });

  it("reads a plain field again only when its value changed", () => {
    const fields = createFields();
    const input = new FakeTextarea();
    input.value = "One line.";
    const field = fields.resolve(input);
    const first = fields.snapshot(field);
    expect(fields.snapshot(field)).toBe(first);
    input.value = "One line. Two.";
    expect(fields.snapshot(field)).not.toBe(first);
    expect(fields.snapshot(field)?.text).toBe("One line. Two.");
  });

  it("refuses an apply range that splits a grapheme cluster", async () => {
    const fields = createFields();
    const input = new FakeInput();
    input.value = "A👩🏽‍💻 B";
    const field = fields.resolve(input);
    const snapshot = fields.snapshot(field) as Snapshot;
    const result = await fields.apply(field, snapshot, {
      start: 2,
      end: 3,
      original: snapshot.text.slice(2, 3),
      replacement: "x",
    });

    expect(result).toEqual({ ok: false, reason: "boundary" });
    expect(input.value).toBe("A👩🏽‍💻 B");
  });

  it("marks CodeMirror unsupported only for its own field", () => {
    const fields = createFields();
    const editor = new FakeElement("DIV");
    editor.className = "cm-editor";
    const editorInput = new FakeInput();
    editorInput.parentElement = editor;
    const ordinary = new FakeTextarea();

    expect(fields.unsupportedEditorIn(editorInput)?.name).toBe("CodeMirror");
    expect(fields.resolve(editorInput)).toBeNull();
    expect(fields.unsupportedEditorIn(ordinary)).toBeNull();
    expect(fields.resolve(ordinary)?.kind).toBe("textarea");
  });
});
