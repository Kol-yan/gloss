// The red dot after a section name in the settings sidebar: something on that
// page does not work. Each page's own code says when; the dot goes with the
// cause.
import { PROBLEM_DOT_HTML } from "../../src/shared/suggestions/ui/status-line";

export type SectionId = "general" | "shortcuts" | "models" | "providers";

export function markSection(section: SectionId, problem: boolean): void {
  const button = document.querySelector<HTMLElement>(`[data-nav="${section}"]`);
  const dot = button?.querySelector(".st-dot");
  if (!button || Boolean(dot) === problem) return;
  if (dot) dot.remove();
  else button.insertAdjacentHTML("beforeend", PROBLEM_DOT_HTML);
}
