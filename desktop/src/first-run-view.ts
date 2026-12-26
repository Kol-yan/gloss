// What the access steps window says. The words in bold are the names macOS
// 27.3 shows in its own settings; an older macOS has one switch instead.
import type { Permission } from "./types";

export interface FirstRunView {
  access: Permission;
  /** macOS lets the person choose single apps, which takes more steps. */
  perApp: boolean;
  /** What macOS calls the settings section. */
  section: string;
  /** No provider is set up yet, so AI and dictation cannot work. */
  needsKey?: boolean;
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
