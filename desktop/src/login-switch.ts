// The "Open at login" row of Settings and of the first launch. macOS keeps
// the choice, so the switch shows only what macOS answers.
import { invoke } from "./bridge";
import { loginLine } from "./general-view";
import type { LoginItem } from "./types";
import { statusRowHtml } from "../../src/shared/suggestions/ui/status-line";

export interface LoginSwitch { refresh(): Promise<void> }

export function createLoginSwitch(parts: {
  row: HTMLElement; input: HTMLInputElement; toggle: HTMLElement; problem: HTMLElement;
}): LoginSwitch {
  let busy = false;

  function render(state: LoginItem, wanted: boolean | null): void {
    const line = loginLine(state, wanted);
    parts.row.hidden = state === "unavailable";
    parts.input.checked = state === "on";
    // Turned off in System Settings: only macOS can turn it on again.
    parts.toggle.hidden = state === "blocked";
    parts.problem.hidden = line === null;
    parts.problem.innerHTML = line ? statusRowHtml(line) : "";
  }

  async function ask(run: () => Promise<LoginItem>, wanted: boolean | null): Promise<void> {
    if (busy) return;
    busy = true;
    parts.input.disabled = true;
    try {
      render(await run(), wanted);
    } catch {
      parts.row.hidden = true;
    } finally {
      busy = false;
      parts.input.disabled = false;
    }
  }

  parts.input.addEventListener("change", () => {
    const enabled = parts.input.checked;
    void ask(() => invoke<LoginItem>("set_open_at_login", { enabled }), enabled);
  });
  parts.problem.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("[data-status-action]")) {
      void invoke("open_app_link", { link: "loginItems" }).catch(() => undefined);
    }
  });

  return { refresh: () => ask(() => invoke<LoginItem>("login_item_state"), null) };
}
