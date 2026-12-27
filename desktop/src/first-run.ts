// The window of the very first launch, and of every later "Allow": how to let
// gloss work in other apps, then what gloss does, one step at a time: a mistake
// to fix, the menu bar, the same in TextEdit, dictation. Rust sends the state
// again with every change and keeps the step, so a restart goes on from there.
import { byId, errorMessage, invoke, listen } from "./bridge";
import {
  accessScreen, holdKey, MENU_LINE, OTHER_APP_LINE, stepAfter, stepFrom, withWords, type AccessStep, type FirstRunView,
} from "./first-run-view";
import { createFirstTry, TRY_FIXED, TRY_HINT, type TryWorker } from "./first-try";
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
const readyLogo = byId<HTMLElement>("ready-logo");
const menuBar = byId<HTMLElement>("menu-bar");
const tryBox = byId<HTMLElement>("try");
const tryHint = byId<HTMLElement>("try-hint");
const tryProblem = byId<HTMLElement>("try-problem");
const loginRow = byId<HTMLElement>("login-row");
const readyNext = byId<HTMLButtonElement>("ready-next");
const readyTextEdit = byId<HTMLButtonElement>("ready-text-edit");
const textEditProblem = byId<HTMLElement>("text-edit-problem");
const readyAddKey = byId<HTMLButtonElement>("ready-add-key");
const say = byId<HTMLElement>("say");
const sayKey = byId<HTMLElement>("say-key");
const sayKeyName = byId<HTMLElement>("say-key-name");
const sayField = byId<HTMLTextAreaElement>("say-field");
const sayDone = byId<HTMLButtonElement>("say-done");

let latest: FirstRunView | null = null;
// The step on the screen. Rust has it too, for the next launch.
let step: ReturnType<typeof stepFrom> = null;
let started = false;
// TextEdit has the sentence, so its button is not offered twice.
let sampleOpened = false;
// What the check of the field said last: the number of fixes, or null.
let fixesLeft: number | null = null;

const firstTry = createFirstTry(
  {
    box: tryBox,
    field: byId<HTMLTextAreaElement>("try-field"),
    marks: byId<HTMLElement>("try-marks"),
    badge: byId<HTMLElement>("try-badge"),
    card: byId<HTMLElement>("try-card"),
    problem: tryProblem,
  },
  () => new Worker(new URL("./local-checker.worker.ts", import.meta.url), { type: "module" }) as unknown as TryWorker,
  (fixes) => {
    fixesLeft = fixes;
    // The person fixed the sentence, so they saw what gloss does.
    if (step === "try" && fixes === 0 && latest) goTo(stepAfter("try", latest));
    else renderReady();
  },
);

const login = createLoginSwitch({
  row: loginRow,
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
  latest = view;
  const screen = accessScreen(view);
  access.hidden = screen === null;
  if (screen) {
    ready.hidden = true;
    say.hidden = true;
    firstTry.stop();
    accessTitle.textContent = screen.title;
    accessNote.textContent = screen.note;
    accessSteps.replaceChildren(...screen.steps.map(stepItem));
    return;
  }
  accessWaiting.hidden = true;
  accessProblem.hidden = true;
  // Only the first state brings a step, from the last launch. After that this
  // page leads, and a state that was on its way must not take it back.
  let next = stepFrom(started ? step : view.step, view);
  started = true;
  if (sampleOpened && next === "otherApp") next = stepAfter(next, view) ?? next;
  if ((ready.hidden && say.hidden) || next !== step) goTo(next);
  else if (step === "dictation") showKey();
  else renderReady();
}

function showKey(): void {
  const key = holdKey(latest?.dictationKey ?? "");
  sayKey.textContent = key.drawn;
  sayKeyName.textContent = key.spoken;
}

function keep(next: typeof step): void {
  if (latest) latest = { ...latest, step: next };
  void invoke("first_run_step", { step: next }).catch(() => undefined);
}

function goTo(next: typeof step): void {
  const wasReady = !ready.hidden;
  if ((latest?.step ?? null) !== next) keep(next);
  step = next;
  textEditProblem.hidden = true;
  if (next === "dictation") {
    ready.hidden = true;
    say.hidden = false;
    firstTry.stop();
    showKey();
    sayField.focus();
    return;
  }
  say.hidden = true;
  ready.hidden = false;
  const over = next === null;
  tryBox.hidden = over;
  tryHint.hidden = over;
  if (over) {
    firstTry.stop();
    tryProblem.hidden = true;
    loginRow.hidden = true;
  } else if (!wasReady) {
    fixesLeft = null;
    firstTry.start(next === "try" ? undefined : TRY_FIXED);
    void login.refresh();
  }
  renderReady();
  if (!wasReady) readyTitle.focus();
}

function renderReady(): void {
  if (!latest || ready.hidden) return;
  const last = step === null || stepAfter(step, latest) === null;
  const offerTextEdit = step === "otherApp" && !sampleOpened;
  readyLogo.hidden = step === "menuBar";
  menuBar.hidden = step !== "menuBar";
  const line = step === "try" ? (fixesLeft ? TRY_HINT : "")
    : step === "menuBar" ? MENU_LINE
    : step === "otherApp" ? OTHER_APP_LINE : "";
  // The same words again would be read aloud again.
  if (tryHint.textContent !== line) tryHint.textContent = line;
  readyTextEdit.hidden = !offerTextEdit;
  readyNext.textContent = last ? "Done" : "Next";
  readyNext.className = offerTextEdit ? "link-button" : "first-go";
  // A key brings the dictation step, so it is offered where that would be.
  readyAddKey.hidden = !(latest.needsKey && last);
}

function goOn(): void {
  const next = step && latest ? stepAfter(step, latest) : null;
  if (next) goTo(next);
  else close();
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
readyNext.addEventListener("click", goOn);
sayDone.addEventListener("click", close);
readyTextEdit.addEventListener("click", () => {
  readyTextEdit.disabled = true;
  textEditProblem.hidden = true;
  void invoke("first_run_text_edit").then(() => {
    sampleOpened = true;
    // Behind TextEdit the window already waits at the next step.
    if (step !== "otherApp" || !latest) return;
    const next = stepAfter("otherApp", latest);
    if (next) return goTo(next);
    // A later launch goes on after TextEdit, not with it again.
    keep("dictation");
    renderReady();
  }, (failure: unknown) => {
    textEditProblem.textContent = errorMessage(failure);
    textEditProblem.hidden = false;
  }).finally(() => { readyTextEdit.disabled = false; });
});
readyAddKey.addEventListener("click", () => {
  // The window stays: with a speech model it goes on to dictation.
  void invoke("open_settings_page", { page: "providers" }).catch(() => undefined);
});

installTips();
// Back from System Settings, where it can be changed too.
window.addEventListener("focus", () => {
  if (!ready.hidden && !tryBox.hidden) void login.refresh();
  // The microphone and the dictation key can change elsewhere too.
  void invoke<FirstRunView>("first_run_state").then(render, () => undefined);
});
// Listening comes first, so no change can fall between the two.
void listen<FirstRunView>("first-run", render)
  .then(() => listen<string>("first-run-words", (words) => {
    const { text, caret } = withWords(sayField.value, sayField.selectionStart, sayField.selectionEnd, words);
    sayField.value = text;
    sayField.setSelectionRange(caret, caret);
  }))
  .then(() => invoke<FirstRunView>("first_run_state"))
  .then(render);
