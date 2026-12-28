import { createHash } from "node:crypto";
import type { ReactElement } from "react";
import { vi } from "vitest";
import { DictateButton } from "@/features/editor/dictate-button";
import { EditorScreen, type EditorScreenProps } from "@/features/editor/editor-screen";
import { SuggestionRail } from "@/features/editor/suggestion-rail";
import { WritingSurface } from "@/features/editor/writing-surface";
import { TextIntentGate } from "@/shared/writing/text-intent";
import { settle, unmount } from "./react-shim";

type Props = Record<string, unknown> & { children?: unknown };

class Field {
  value = "";
  selectionStart = 0;
  selectionEnd = 0;
}

function find(node: unknown, type: unknown): Props | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, type);
      if (found) return found;
    }
    return null;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return null;
  const element = node as ReactElement<Props>;
  return element.type === type ? element.props : find(element.props.children, type);
}

/** Only the clock of the test moves time: sentences are hashed at once, so a
 * busy computer cannot finish a hash after the step that needs it. */
export function startTestClock(): void {
  vi.useFakeTimers();
  vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation(async (_name, data) =>
    new Uint8Array(createHash("sha256").update(data as Uint8Array).digest()).buffer);
}

/** The editor page around the real component, without a browser. The test file
 * replaces "react" with the shim and starts the test clock. */
export function editorScreen(props: EditorScreenProps) {
  const field = new Field();
  const container = new EventTarget();
  const body = {};
  Object.assign(globalThis, {
    HTMLTextAreaElement: Field,
    HTMLElement: class {},
    document: Object.assign(new EventTarget(), { body, activeElement: body }),
    window: Object.assign(new EventTarget(), { matchMedia: () => ({ matches: false }) }),
  });
  const textIntent = new TextIntentGate();
  textIntent.setScope("learner-a", 0);
  const surface = {
    caret: () => field.selectionStart,
    selection: () => null,
    focus: () => undefined,
    reveal: () => undefined,
    anchorOf: () => null,
  };
  let tree: ReactElement<Props>;
  const draw = () => {
    tree = settle(() => EditorScreen({ textIntent, ...props }) as ReactElement<Props>, (drawn) => {
      (drawn.props.ref as { current: unknown }).current = container;
      (find(drawn, WritingSurface)!.handleRef as { current: unknown }).current = surface;
    });
    field.value = find(tree, WritingSurface)!.value as string;
  };
  const wait = async (ms: number) => {
    for (let left = ms; left > 0; left -= 50) {
      await vi.advanceTimersByTimeAsync(Math.min(50, left));
      draw();
    }
  };
  const input = (kind: string) => {
    const event = Object.assign(new Event(kind), { inputType: "insertText" });
    Object.defineProperties(event, { target: { value: field }, isTrusted: { value: true } });
    container.dispatchEvent(event);
  };
  draw();
  return {
    text: () => find(tree, WritingSurface)!.value as string,
    rail: () => find(tree, SuggestionRail) as unknown as Parameters<typeof SuggestionRail>[0],
    wait,
    placeCaret(at: number) { field.selectionStart = field.selectionEnd = at; },
    /** The person types this at the caret. */
    type(added: string) {
      const at = field.selectionStart;
      input("beforeinput");
      field.value = field.value.slice(0, at) + added + field.value.slice(at);
      field.selectionStart = field.selectionEnd = at + added.length;
      input("input");
      (find(tree, WritingSurface)!.onChange as (text: string, composing: boolean) => void)(field.value, false);
      draw();
    },
    /** Returns what the page says beside the Dictate button, if anything. */
    dictated(spoken: string): string | void {
      const said = (find(tree, DictateButton)!.onText as (text: string) => string | void)(spoken);
      draw();
      return said;
    },
    act(run: () => void) { run(); draw(); },
    close: unmount,
  };
}
