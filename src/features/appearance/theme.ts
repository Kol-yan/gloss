import type { Appearance } from "@/shared/contracts";

// Practice and the editor opened from gloss for Mac follow its Appearance
// setting. The last answer stays in this browser so the next page starts in
// the right colours instead of flashing.
export const APPEARANCE_KEY = "gloss-appearance-v1";

/** Runs before the first paint; written out as text in the page head. */
export const APPEARANCE_SCRIPT =
  `try{var a=localStorage.getItem("${APPEARANCE_KEY}");if(a==="light"||a==="dark")document.documentElement.dataset.theme=a}catch(e){}`;

export function applyAppearance(appearance: Appearance, root: HTMLElement = document.documentElement): void {
  if (appearance === "system") delete root.dataset.theme;
  else root.dataset.theme = appearance;
  try {
    if (appearance === "system") window.localStorage.removeItem(APPEARANCE_KEY);
    else window.localStorage.setItem(APPEARANCE_KEY, appearance);
  } catch {
    // Without storage the page still has the right colours; only the next one flashes.
  }
}
