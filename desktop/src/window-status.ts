// The status line of the card and the window, with its one action. Apart from
// status-view.ts because the badge shows the same words but may not call these
// commands.
import { fallbackSettingsTarget } from "../../src/shared/suggestions/ui/fallback-link";
import { renderStatusLine, type StatusActionId } from "../../src/shared/suggestions/ui/status-line";
import { windowStatus, type ProblemView } from "./status-view";
import { offersCopyFix, writeRefusalLine, type MacCompactModel } from "./window-model";

/** The truthful one-line reason for a refused write, on the same status
 * place as every other line. It is the last click's line, so it carries
 * `is-last-click` like the shared Copy fix line and a lasting problem
 * below it stays hidden behind it. An app-refused write keeps the shared
 * line (with Copy fix) and draws nothing here. */
export function appendWriteRefusal(host: Element, view: Pick<MacCompactModel, "writeRefusal" | "failed">): void {
  if (offersCopyFix(view)) return;
  const model = writeRefusalLine(view.writeRefusal);
  if (!model) return;
  const line = renderStatusLine(model);
  line.setAttribute("class", `${line.getAttribute("class")} is-last-click`);
  host.append(line);
}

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
