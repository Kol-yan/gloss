// The window of the very first launch, and of every later "Allow": how to let
// gloss work in other apps, then a field to try it. Rust sends the access
// again with every change, so the window moves on by itself.
import { byId, errorMessage, invoke, listen } from "./bridge";
import { accessScreen, type AccessStep, type FirstRunView } from "./first-run-view";
import { createFirstTry, type TryWorker } from "./first-try";
import { createLoginSwitch } from "./login-switch";
import { installTips } from "./tips";
import { statusLineFor, statusRowHtml } from "../../src/shared/suggestions/ui/status-line";

const access = byId<HTMLElement>("access");
const accessTitle = byId<HTMLElement>("access-title");
const accessSteps = byId<HTMLElement>("access-steps");
const accessNote = byId<HTMLElement>("access-note");
const openAccess = byId<HTMLButtonElement>("open-access");
const accessLater = byId<HTMLButtonElement>("access-later");
const accessWaiting = byId<HTMLElement>("access-waiting");
const accessProblem = byId<HTMLElement>("access-problem");
const ready = byId<HTMLElement>("ready");
const readyTitle = byId<HTMLElement>("ready-title");
const readyDone = byId<HTMLButtonElement>("ready-done");
const readyAddKey = byId<HTMLButtonElement>("ready-add-key");

const firstTry = createFirstTry(
  {
    box: byId<HTMLElement>("try"),
    field: byId<HTMLTextAreaElement>("try-field"),
    marks: byId<HTMLElement>("try-marks"),
    badge: byId<HTMLElement>("try-badge"),
    card: byId<HTMLElement>("try-card"),
    hint: byId<HTMLElement>("try-hint"),
    problem: byId<HTMLElement>("try-problem"),
  },
  () => new Worker(new URL("./local-checker.worker.ts", import.meta.url), { type: "module" }) as unknown as TryWorker,
);

const login = createLoginSwitch({
  row: byId<HTMLElement>("login-row"),
  input: byId<HTMLInputElement>("open-at-login"),
  toggle: byId<HTMLElement>("login-toggle"),
  problem: byId<HTMLElement>("login-problem"),
});

let section = "";

function stepItem(step: AccessStep): HTMLElement {
  const item = document.createElement("li");
  const words = document.createElement("span");
  words.append(...step.parts.filter((part) => part !== "").map((part) => {
    if (typeof part === "string") return part;
    const strong = document.createElement("b");
    strong.textContent = part.name;
    return strong;
  }));
  item.append(words);
  if (step.why) {
    const mark = document.createElement("span");
    mark.className = "q";
    mark.setAttribute("tabindex", "0");
    mark.setAttribute("role", "note");
    mark.setAttribute("aria-label", step.why);
    const tip = document.createElement("span");
    tip.className = "tb";
    tip.setAttribute("role", "tooltip");
    tip.textContent = step.why;
    mark.append("?", tip);
    words.append(" ", mark);
  }
  return item;
}

function render(view: FirstRunView): void {
  section = view.section;
  readyAddKey.hidden = !view.needsKey;
  const screen = accessScreen(view);
  access.hidden = screen === null;
  if (screen) {
    ready.hidden = true;
    firstTry.stop();
    accessTitle.textContent = screen.title;
    accessNote.textContent = screen.note;
    accessSteps.replaceChildren(...screen.steps.map(stepItem));
    return;
  }
  accessWaiting.hidden = true;
  accessProblem.hidden = true;
  if (!ready.hidden) return;
  ready.hidden = false;
  firstTry.start();
  void login.refresh();
  readyTitle.focus();
}

function close(): void {
  void invoke("first_run_close").catch(() => undefined);
}

openAccess.addEventListener("click", () => {
  accessProblem.hidden = true;
  void invoke("open_accessibility_settings").then(() => {
    accessWaiting.hidden = access.hidden;
  }, (failure: unknown) => {
    accessWaiting.hidden = true;
    const line = statusLineFor({ kind: "permission_off", permission: "accessibility", settingsFailed: true, section });
    // The window's own button is the way to try again.
    accessProblem.innerHTML = line ? statusRowHtml({ ...line, action: null }) : errorMessage(failure);
    accessProblem.hidden = false;
  });
});
accessLater.addEventListener("click", close);
readyDone.addEventListener("click", close);
readyAddKey.addEventListener("click", () => {
  // The window stays when Settings did not open.
  void invoke("open_settings_page", { page: "providers" }).then(close, () => undefined);
});

installTips();
// Back from System Settings, where it can be changed too.
window.addEventListener("focus", () => {
  if (!ready.hidden) void login.refresh();
});
// Listening comes first, so no change can fall between the two.
void listen<FirstRunView>("first-run", render)
  .then(() => invoke<FirstRunView>("first_run_state"))
  .then(render);
