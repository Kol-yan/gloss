// The status line of the card and the window, with its one action. Apart from
// status-view.ts because the badge shows the same words but may not call these
// commands.
import { fallbackSettingsTarget } from "../../src/shared/suggestions/ui/fallback-link";
import { renderStatusLine, type StatusActionId } from "../../src/shared/suggestions/ui/status-line";
import { windowStatus, type ProblemView } from "./status-view";

export function appendWindowStatus(
  host: Element,
  view: ProblemView,
  send: (command: string, args?: Record<string, unknown>) => unknown,
): void {
  const model = windowStatus(view);
  if (!model) return;
  host.append(renderStatusLine(model, {
    onAction: (id: StatusActionId) => {
      if (id === "fallback") void send("open_settings_page", { page: fallbackSettingsTarget(view.providerPauseTask).page });
      else if (id === "update-key") void send("open_settings_page", { page: "providers" });
      else if (id === "open-models") void send("open_settings_page", { page: view.problem?.kind === "mac_model" ? "models-writing" : "models" });
      else if (id === "retry") void send("status_retry");
    },
  }));
}
