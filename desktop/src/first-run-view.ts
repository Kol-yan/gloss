// What the access steps window says. The words in bold are the names macOS
// 27.3 shows in its own settings; an older macOS has one switch instead.
import type { Permission } from "./types";

/** "later": the person said "Not now" before macOS let gloss in. */
export type FirstStep = "later" | "try" | "menuBar" | "otherApp" | "dictation";

export interface FirstRunView {
  access: Permission;
  /** macOS lets the person choose single apps, which takes more steps. */
  perApp: boolean;
  /** What macOS calls the settings section. */
  section: string;
  /** No provider is set up yet, so AI and dictation cannot work. */
  needsKey?: boolean;
  /** Where the steps go on; null once they are over. */
  step?: FirstStep | null;
  /** gloss would check a TextEdit document by itself. */
  otherApp?: boolean;
  /** The saved dictation key; null while dictation cannot work. */
  dictationKey?: string | null;
}

/** Plain text, or a name to look for on the screen. */
export type StepPart = string | { name: string };

export interface AccessStep {
  parts: StepPart[];
  /** Shown behind a "?". */
  why?: string;
}

export interface AccessScreen {
  title: string;
  steps: AccessStep[];
  note: string;
}

const name = (text: string): StepPart => ({ name: text });

// macOS warns that such an app could do anything. This says what gloss does
// with it, and only what the code does: secure fields are refused in
// platform/privacy_gate.rs, and nothing in the app captures the screen.
const WHAT_GLOSS_READS = "gloss reads the field you write in. It does not read password fields or record your screen.";

/** The steps to show, or null when gloss may already work in every app. */
export function accessScreen(view: FirstRunView): AccessScreen | null {
  if (view.access === "granted" || view.access === "notRequired") return null;
  if (!view.perApp) {
    return {
      title: "Let gloss work in your apps",
      steps: [{ parts: ["Turn on ", name("gloss"), " in the list"] }],
      note: WHAT_GLOSS_READS,
    };
  }
  const partial = view.access === "partial";
  return {
    title: partial ? "Let gloss work in all your apps" : "Let gloss work in your apps",
    steps: [
      // Access to a few apps is taken back first, then given for all.
      ...(partial ? [{ parts: ["Select ", name("gloss"), " and click ", name("\u2212")] }] : []),
      { parts: ["Click ", name("+"), " and choose ", name("gloss"), partial ? " again" : ""] },
      {
        parts: ["Click ", name("Override System Protections")],
        why: "With Choose Apps, the dictation key and pasting may not work.",
      },
      { parts: ["Click ", name("OK"), " on each line, then enter your password"] },
    ],
    note: `macOS asks this about any app that works inside other apps, and only macOS sees your password. ${WHAT_GLOSS_READS}`,
  };
}

export const MENU_LINE = "gloss lives up here, in the menu bar.";
export const OTHER_APP_LINE = "Now the same in another app.";

type ShownStep = Exclude<FirstStep, "later">;

/** The step to show: the wanted one, or the next one that works here. Null
 * when nothing is left. */
export function stepFrom(wanted: FirstStep | null | undefined, view: FirstRunView): ShownStep | null {
  if (!wanted) return null;
  const order: ShownStep[] = ["try", "menuBar", "otherApp", "dictation"];
  const works = (step: ShownStep) =>
    step === "otherApp" ? view.otherApp === true : step === "dictation" ? Boolean(view.dictationKey) : true;
  return order.slice(wanted === "later" ? 0 : order.indexOf(wanted)).find(works) ?? null;
}

export function stepAfter(step: ShownStep, view: FirstRunView): ShownStep | null {
  if (step === "try") return stepFrom("menuBar", view);
  if (step === "menuBar") return stepFrom("otherApp", view);
  return step === "otherApp" ? stepFrom("dictation", view) : null;
}

/** The dictation key as it is drawn on a key and as it is read aloud. */
export function holdKey(accelerator: string): { drawn: string; spoken: string } {
  const right = /^right(command|option|control)$/iu.exec(accelerator.trim())?.[1].toLowerCase();
  const signs: Record<string, [string, string]> = {
    command: ["\u2318", "Command"], cmd: ["\u2318", "Command"], super: ["\u2318", "Command"],
    option: ["\u2325", "Option"], alt: ["\u2325", "Option"],
    control: ["\u2303", "Control"], ctrl: ["\u2303", "Control"],
    shift: ["\u21e7", "Shift"],
  };
  if (right) return { drawn: `right ${signs[right][0]}`, spoken: `Right ${signs[right][1]}` };
  const keys = accelerator.split("+").map((token) => token.trim()).filter(Boolean)
    .map((token) => signs[token.toLowerCase()] ?? [token.length === 1 ? token.toUpperCase() : token, token]);
  return { drawn: keys.map(([sign]) => sign).join(""), spoken: keys.map(([, word]) => word).join(" ") };
}

/** The text with the spoken words at the caret, and the caret after them. */
export function withWords(text: string, start: number, end: number, words: string): { text: string; caret: number } {
  const before = text.slice(0, start);
  const added = (before && !/\s$/u.test(before) ? " " : "") + words;
  return { text: before + added + text.slice(end), caret: before.length + added.length };
}
