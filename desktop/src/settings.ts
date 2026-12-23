import { byId, errorMessage, invoke, listen } from "./bridge";
import { aiApi } from "./ai-api";
import { renderCheckLanguages } from "./check-languages";
import { startAutomaticCheck, type CheckWorker } from "./automatic-check";
import { renderDisabledPrograms } from "./disabled-programs";
import {
  learningJournalExportFailureMessage,
  learningJournalExportMessage,
  learningJournalImportFailureMessage,
  learningJournalImportMessage,
} from "./learning-journal";
import { checkAsYouTypeNote, generalStatus, permissionView, tipShift, versionDetails, versionLine } from "./general-view";
import type { Overview } from "./types";
import type { ForgetTextsResponse } from "../../src/shared/contracts";

const checkKey = byId<HTMLButtonElement>("check-key");
const dictationKey = byId<HTMLButtonElement>("dictation-key");
const dictationShortcut = byId<HTMLSelectElement>("dictation-shortcut");
const dictationMaxDuration = byId<HTMLSelectElement>("dictation-max-duration");
const dictationLimit = byId<HTMLParagraphElement>("dictation-limit");
const dictationError = byId<HTMLParagraphElement>("dictation-error");
const dictationByokNote = byId<HTMLParagraphElement>("dictation-byok-note");
const resetShortcuts = byId<HTMLButtonElement>("reset-shortcuts");
const shortcutError = byId<HTMLParagraphElement>("shortcut-error");
const checkAsYouType = byId<HTMLInputElement>("check-as-you-type");
const disabledPrograms = byId<HTMLDivElement>("disabled-programs");
const disabledProgramsError = byId<HTMLParagraphElement>("disabled-programs-error");
const accessibility = byId<HTMLButtonElement>("accessibility");
const accessibilityStatus = byId<HTMLSpanElement>("accessibility-status");
const microphone = byId<HTMLButtonElement>("microphone");
const microphoneAlert = byId<HTMLElement>("microphone-alert");
const microphoneAlertButton = byId<HTMLButtonElement>("microphone-alert-button");
const microphoneRow = byId<HTMLElement>("microphone-row");
const microphoneAllowed = byId<HTMLElement>("microphone-allowed");
const microphoneNotAsked = byId<HTMLElement>("microphone-not-asked");
const permissionsCard = byId<HTMLElement>("permissions");
const accessibilityAlert = byId<HTMLElement>("accessibility-alert");
const accessibilityError = byId<HTMLParagraphElement>("accessibility-error");
const checkAsYouTypeNoteEl = byId<HTMLElement>("check-as-you-type-note");
const accessibilityRow = byId<HTMLElement>("accessibility-row");
const generalCheckKey = byId<HTMLElement>("general-check-key");
const generalDictationKey = byId<HTMLElement>("general-dictation-key");
const changeCheckKey = byId<HTMLButtonElement>("change-check-key");
const changeDictationKey = byId<HTMLButtonElement>("change-dictation-key");
const keyLive = byId<HTMLParagraphElement>("key-live");
const status = byId<HTMLParagraphElement>("status");
const server = byId<HTMLInputElement>("server");
const copyServer = byId<HTMLButtonElement>("copy-server");
const version = byId<HTMLElement>("version");
const engineVersion = byId<HTMLSpanElement>("engine-version");
const copyVersion = byId<HTMLButtonElement>("copy-version");
const dictationUnavailableNote = byId<HTMLParagraphElement>("dictation-unavailable-note");
const checkUnavailableNote = byId<HTMLParagraphElement>("check-unavailable-note");

const learningJournal = byId<HTMLElement>("learning-journal");
const exportLearningJournal = byId<HTMLButtonElement>("export-learning-journal");
const importLearningJournal = byId<HTMLButtonElement>("import-learning-journal");
const learningJournalStatus = byId<HTMLParagraphElement>("learning-journal-status");
const learningImportDialog = byId<HTMLDialogElement>("learning-import-confirmation");
const learningImportConfirm = byId<HTMLButtonElement>("learning-import-confirm");
const learningImportCancel = byId<HTMLButtonElement>("learning-import-cancel");
const forgetTextsButton = byId<HTMLButtonElement>("forget-texts");
const forgetTextsDialog = byId<HTMLDialogElement>("forget-texts-confirmation");
const forgetTextsConfirm = byId<HTMLButtonElement>("forget-texts-confirm");
const forgetTextsCancel = byId<HTMLButtonElement>("forget-texts-cancel");
const openEditor = byId<HTMLButtonElement>("open-editor");
const openPractice = byId<HTMLButtonElement>("open-practice");

let os = "";
let latestOverview: Overview | null = null;
// The button that is recording a new key.
let recording: HTMLButtonElement | null = null;
let savingDisabledPrograms = false;
let learningJournalBusy = false;
let pendingLearningJournal: string | null = null;
let copiedTimer: number | undefined;

const FORGET_POLL_MS = 3000;

forgetTextsButton.addEventListener("click", () => forgetTextsDialog.showModal());
forgetTextsCancel.addEventListener("click", () => forgetTextsDialog.close());
forgetTextsConfirm.addEventListener("click", () => {
  forgetTextsDialog.close();
  void forgetCheckedText();
});

async function forgetCheckedText(): Promise<void> {
  if (forgetTextsButton.disabled) return;
  forgetTextsButton.disabled = true;
  learningJournalStatus.textContent = "Clearing writing checks…";
  try {
    let result = await invoke<ForgetTextsResponse>("forget_texts");
    while (result.status === "pending") {
      await new Promise<void>((resolve) => window.setTimeout(resolve, FORGET_POLL_MS));
      result = await invoke<ForgetTextsResponse>("forget_texts", { operationId: result.operationId });
    }
    learningJournalStatus.textContent = "Writing checks cleared.";
  } catch {
    learningJournalStatus.textContent = "Couldn't confirm the deletion. Try again.";
  } finally {
    forgetTextsButton.disabled = false;
  }
}

// Shortcut accelerators as people read them: ⌃⌥G on macOS, Ctrl+Alt+G elsewhere.
function keys(accelerator: string): string {
  const rightKey = accelerator.trim().toLowerCase();
  if (rightKey === "rightcommand") return "Right Command";
  if (rightKey === "rightoption") return "Right Option";
  if (rightKey === "rightcontrol") return "Right Control";
  return accelerator
    .split("+")
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) => {
      switch (token.toUpperCase()) {
        case "CONTROL":
        case "CTRL":
          return os === "macos" ? "⌃" : "Ctrl";
        case "OPTION":
        case "ALT":
          return os === "macos" ? "⌥" : "Alt";
        case "SHIFT":
          return os === "macos" ? "⇧" : "Shift";
        case "COMMAND":
        case "CMD":
        case "SUPER":
          return os === "macos" ? "⌘" : "Super";
        default:
          return token.length === 1 ? token.toUpperCase() : token;
      }
    })
    .join(os === "macos" ? "" : "+");
}

// One status line: a shortcut error first, then a notice that matters.
function renderStatus(overview: Overview) {
  const current = generalStatus(overview);
  status.className = current ? `status ${current.kind}` : "status";
  status.textContent = current?.text ?? "";
}

function render(overview: Overview) {
  latestOverview = overview;
  // The engine can answer later than this window opens.
  if (savedLanguages === null) void syncCheckLanguages();
  os = overview.os;
  checkKey.dataset.value = overview.settings.checkShortcut;
  const isPhysicalKey = ["RightCommand", "RightOption", "RightControl"].includes(overview.settings.dictationShortcut);
  const permission = permissionView(overview);
  const mac = permission.macos;
  learningJournal.toggleAttribute("hidden", !mac);
  for (const option of dictationShortcut.options) {
    if (option.value !== "custom") {
      option.disabled = !mac;
      option.hidden = !mac;
    }
  }
  dictationShortcut.value = isPhysicalKey && mac ? overview.settings.dictationShortcut : "custom";
  dictationKey.dataset.value = isPhysicalKey ? "" : overview.settings.dictationShortcut;
  dictationKey.hidden = dictationShortcut.value !== "custom";
  if (!recording) {
    checkKey.textContent = keys(overview.settings.checkShortcut);
    dictationKey.textContent = dictationKey.dataset.value
      ? keys(dictationKey.dataset.value)
      : "Record a combination";
  }
  generalCheckKey.textContent = keys(overview.settings.checkShortcut);
  generalDictationKey.textContent = keys(overview.settings.dictationShortcut);
  dictationMaxDuration.value = String(overview.settings.dictationMaxDurationMinutes);
  dictationLimit.textContent = `Up to ${overview.settings.dictationMaxDurationMinutes} minutes per recording. The server may set a shorter limit.`;
  dictationByokNote.hidden = overview.account.accessMode !== "byok";
  renderStatus(overview);
  server.value = overview.settings.serverUrl;
  // The whole address shows, never cut: the field is as wide as its text.
  server.style.width = `calc(${server.value.length}ch + 2px)`;
  // The permission rows are macOS-specific; elsewhere the system asks itself.
  // A missing permission shows one alert at the top instead of its row.
  const allowed = permission.accessibility === "allowed";
  accessibilityAlert.toggleAttribute("hidden", !mac || allowed);
  const accessibilityHidden = accessibilityRow.toggleAttribute("hidden", !mac || !allowed);
  accessibilityStatus.dataset.state = allowed ? "on" : "off";
  accessibilityStatus.textContent = allowed ? "Allowed" : "Off";
  const mic = permission.microphone;
  microphoneAlert.toggleAttribute("hidden", !mac || mic !== "off");
  const microphoneHidden = microphoneRow.toggleAttribute("hidden", !mac || mic === "off" || mic === "none");
  microphoneAllowed.toggleAttribute("hidden", mic !== "allowed");
  microphoneNotAsked.toggleAttribute("hidden", mic !== "notAsked");
  microphone.toggleAttribute("hidden", mic !== "unknown");
  permissionsCard.toggleAttribute("hidden", !mac || (accessibilityHidden && microphoneHidden));
  keyLive.hidden = !overview.account.shortcutPressed;
  // Checking as you type needs the same Accessibility permission anyway.
  checkAsYouType.checked = overview.settings.checkAsYouType;
  checkAsYouTypeNoteEl.textContent = checkAsYouTypeNote(overview);
  checkAsYouTypeNoteEl.toggleAttribute("hidden", checkAsYouTypeNoteEl.textContent === "");
  renderDisabledPrograms({
    container: disabledPrograms,
    disabledPrograms: overview.settings.disabledPrograms,
    currentProgram: overview.currentProgram,
    availablePrograms: overview.availablePrograms,
    onChange: (programs) => {
      if (savingDisabledPrograms) return;
      savingDisabledPrograms = true;
      disabledProgramsError.textContent = "";
      disabledPrograms.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>("input, button, select").forEach((control) => {
        control.disabled = true;
      });
      void invoke<Overview>("save_disabled_programs", { programs })
        .then(render)
        .catch((failure) => {
          if (latestOverview) render(latestOverview);
          disabledProgramsError.textContent = errorMessage(failure);
        })
        .finally(() => {
          savingDisabledPrograms = false;
        });
    },
  });
  checkAsYouType.closest(".setting-row")?.toggleAttribute("hidden", !mac);
  version.textContent = versionLine(overview);
  engineVersion.textContent = overview.engineVersion ? `Engine ${overview.engineVersion}` : "";
  dictationUnavailableNote.hidden = mac;
  checkUnavailableNote.hidden = !mac || permission.accessibility === "allowed";
}

// The Mac checks: Harper runs in a worker of this webview, the shared check
// pipeline decides what is published, and Rust keeps capture, positions and drawing.
const automaticCheck = startAutomaticCheck({
  invoke,
  listen,
  createWorker: () =>
    new Worker(new URL("./local-checker.worker.ts", import.meta.url), { type: "module" }) as unknown as CheckWorker,
});

// Languages to check. The server keeps them, so a change made in the browser
// shows up here the next time this window is in front.
const checkLanguages = byId<HTMLElement>("check-languages");
const checkLanguagesError = byId<HTMLParagraphElement>("check-languages-error");
let savedLanguages: string[] | null = null;
let languagesBusy = false;

function showCheckLanguages() {
  renderCheckLanguages(checkLanguages, savedLanguages ?? [], languagesBusy || savedLanguages === null, (next) => {
    void syncCheckLanguages(next);
  });
}

async function syncCheckLanguages(next?: string[]) {
  if (languagesBusy) return;
  languagesBusy = true;
  if (next) {
    checkLanguagesError.textContent = "";
    showCheckLanguages();
  }
  try {
    savedLanguages = (await (next ? aiApi.saveCheckLanguages(next) : aiApi.checkLanguages())).languages;
    checkLanguagesError.textContent = "";
    if (next) automaticCheck.settingsChanged();
  } catch {
    // Starting up is not an error: the list is read again when the app answers.
    if (next) checkLanguagesError.textContent = "Couldn't save the languages. Try again.";
  } finally {
    languagesBusy = false;
    showCheckLanguages();
  }
}

showCheckLanguages();
window.addEventListener("focus", () => void syncCheckLanguages());

function selectedDictationShortcut(): string | null {
  if (dictationShortcut.value === "custom") {
    const custom = dictationKey.dataset.value?.trim();
    return custom || null;
  }
  return dictationShortcut.value;
}

function selectedDictationDuration(): number {
  const minutes = Number(dictationMaxDuration.value);
  return [5, 15, 30].includes(minutes) ? minutes : 15;
}

function saveDictationSettings(dictation: string, maxDurationMinutes: number) {
  if (shortcutBusy) return;
  clearRecording();
  shortcutBusy = true;
  dictationError.textContent = "";
  dictationShortcut.disabled = true;
  dictationKey.disabled = true;
  dictationMaxDuration.disabled = true;
  const previous = latestOverview;
  queueShortcut(async () => {
    try {
      render(await invoke<Overview>("save_dictation_settings", { dictation, maxDurationMinutes }));
    } catch (failure) {
      if (previous) render(previous);
      dictationError.textContent = errorMessage(failure);
    } finally {
      shortcutBusy = false;
      dictationShortcut.disabled = false;
      dictationKey.disabled = false;
      dictationMaxDuration.disabled = false;
    }
  });
}

async function run(button: HTMLButtonElement | null, error: HTMLElement | null, action: () => Promise<Overview>) {
  if (button) button.disabled = true;
  if (error) error.textContent = "";
  try {
    render(await action());
    return true;
  } catch (failure) {
    if (error) error.textContent = errorMessage(failure);
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}

accessibility.addEventListener("click", () => {
  void run(accessibility, accessibilityError, () => invoke<Overview>("open_accessibility_settings"));
});
microphone.addEventListener("click", () => void invoke("open_microphone_settings"));
openEditor.addEventListener("click", () => void invoke("open_editor"));
const copySigninLink = byId<HTMLButtonElement>("copy-signin-link");
const practiceStatus = byId<HTMLElement>("practice-status");
const signinLinkError = byId<HTMLElement>("signin-link-error");
let linkCopiedTimer = 0;
// Success needs no line: the browser window shows itself, and the copy button
// says "Copied". Only a failure is written under its row.
async function runPracticeAction(button: HTMLButtonElement, problem: HTMLElement, command: string): Promise<boolean> {
  button.disabled = true;
  problem.textContent = "";
  try {
    await invoke(command);
    return true;
  } catch (failure) {
    problem.textContent = errorMessage(failure);
    return false;
  } finally {
    button.disabled = false;
  }
}
openPractice.addEventListener("click", () => void runPracticeAction(openPractice, practiceStatus, "open_practice"));
copySigninLink.addEventListener("click", async () => {
  if (!(await runPracticeAction(copySigninLink, signinLinkError, "copy_practice_signin_link"))) return;
  copySigninLink.textContent = "Copied";
  window.clearTimeout(linkCopiedTimer);
  linkCopiedTimer = window.setTimeout(() => {
    copySigninLink.textContent = "Copy sign-in link";
  }, 1500);
});
microphoneAlertButton.addEventListener("click", () => void invoke("open_microphone_settings"));

// "Change" opens the Shortcuts page and focuses its control; recording stays there.
function openShortcutControl(control: HTMLElement) {
  document.querySelector<HTMLButtonElement>('[data-nav="shortcuts"]')?.click();
  control.focus();
}
changeCheckKey.addEventListener("click", () => openShortcutControl(checkKey));
changeDictationKey.addEventListener("click", () => openShortcutControl(dictationShortcut));

async function copyServerAddress() {
  try {
    await navigator.clipboard.writeText(server.value);
  } catch {
    // Without clipboard access, select the address so the person can copy it.
    server.select();
    return;
  }
  copyServer.textContent = "Copied";
  window.clearTimeout(copiedTimer);
  copiedTimer = window.setTimeout(() => {
    copyServer.textContent = "Copy";
  }, 1500);
}
copyServer.addEventListener("click", () => void copyServerAddress());

let versionCopiedTimer: number | undefined;
copyVersion.addEventListener("click", () => {
  if (!latestOverview) return;
  void navigator.clipboard.writeText(versionDetails(latestOverview)).then(() => "Copied", () => "Could not copy").then((label) => {
    copyVersion.textContent = label;
    window.clearTimeout(versionCopiedTimer);
    versionCopiedTimer = window.setTimeout(() => {
      copyVersion.textContent = "Copy version";
    }, 1500);
  });
});

// Escape hides the "?" tooltip that is focused or hovered (WCAG 1.4.13);
// leaving the mark, or leaving its focus, shows it again.
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const tips = [...document.querySelectorAll<HTMLElement>(".q:hover .tb, .q:focus .tb")].filter((tip) => !tip.hidden);
  for (const tip of tips) tip.hidden = true;
  if (tips.length) event.preventDefault();
});
function showTipOf(target: EventTarget | null) {
  const tip = target instanceof Element ? target.closest(".q")?.querySelector<HTMLElement>(".tb") : null;
  if (tip) tip.hidden = false;
}
document.addEventListener("mouseleave", (event) => showTipOf(event.target), true);
document.addEventListener("focusout", (event) => showTipOf(event.target));

// A "?" near the window edge moves its text sideways so it stays readable.
function fitTip(target: EventTarget | null) {
  const tip = target instanceof Element ? target.closest(".q")?.querySelector<HTMLElement>(".tb") : null;
  if (!tip) return;
  tip.style.removeProperty("--tip-shift");
  const shift = tipShift(tip.getBoundingClientRect(), window.innerWidth);
  if (shift) tip.style.setProperty("--tip-shift", `${shift}px`);
}
document.addEventListener("mouseover", (event) => fitTip(event.target));
document.addEventListener("focusin", (event) => fitTip(event.target));
exportLearningJournal.addEventListener("click", () => {
  if (learningJournalBusy) return;
  learningJournalBusy = true;
  learningJournalStatus.textContent = "";
  exportLearningJournal.disabled = true;
  importLearningJournal.disabled = true;
  void invoke<string | null>("export_learning_journal")
    .then((savedPath) => {
      if (savedPath) learningJournalStatus.textContent = learningJournalExportMessage(savedPath);
    })
    .catch((failure) => {
      learningJournalStatus.textContent = learningJournalExportFailureMessage(failure);
    })
    .finally(() => {
      learningJournalBusy = false;
      exportLearningJournal.disabled = false;
      importLearningJournal.disabled = false;
    });
});
importLearningJournal.addEventListener("click", () => {
  if (learningJournalBusy) return;
  learningJournalBusy = true;
  learningJournalStatus.textContent = "";
  exportLearningJournal.disabled = true;
  importLearningJournal.disabled = true;
  void invoke<string | null>("choose_learning_journal")
    .then((contents) => {
      if (contents === null) return;
      pendingLearningJournal = contents;
      learningImportDialog.showModal();
    })
    .catch(() => {
      learningJournalStatus.textContent = learningJournalImportFailureMessage(null);
    })
    .finally(() => {
      learningJournalBusy = false;
      exportLearningJournal.disabled = false;
      importLearningJournal.disabled = false;
    });
});
learningImportCancel.addEventListener("click", () => {
  pendingLearningJournal = null;
  learningImportDialog.close();
});
learningImportDialog.addEventListener("cancel", () => {
  pendingLearningJournal = null;
});
learningImportConfirm.addEventListener("click", () => {
  if (learningJournalBusy || pendingLearningJournal === null) {
    learningImportDialog.close();
    return;
  }
  const contents = pendingLearningJournal;
  pendingLearningJournal = null;
  learningImportDialog.close();
  learningJournalBusy = true;
  learningJournalStatus.textContent = "";
  exportLearningJournal.disabled = true;
  importLearningJournal.disabled = true;
  void invoke<{ imported: number; alreadyPresent: number }>("import_learning_journal", { contents })
    .then((result) => {
      learningJournalStatus.textContent = learningJournalImportMessage(result);
    })
    .catch((failure) => {
      learningJournalStatus.textContent = learningJournalImportFailureMessage(failure);
    })
    .finally(() => {
      learningJournalBusy = false;
      exportLearningJournal.disabled = false;
      importLearningJournal.disabled = false;
    });
});
checkAsYouType.addEventListener("change", () => {
  void run(null, null, () =>
    invoke<Overview>("set_check_as_you_type", { enabled: checkAsYouType.checked }),
  );
});

// A shortcut is recorded by clicking it and pressing the keys together. While
// a field records, global shortcuts are paused; the native modifier monitor
// ignores this app's focused windows, so recording never starts dictation.
const KEY_NAMES: Record<string, string> = {
  Space: "Space",
  Comma: "Comma",
  Period: "Period",
  Slash: "Slash",
  Semicolon: "Semicolon",
  Quote: "Quote",
  BracketLeft: "BracketLeft",
  BracketRight: "BracketRight",
  Backslash: "Backslash",
  Minus: "Minus",
  Equal: "Equal",
  Backquote: "Backquote",
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
};

function keyName(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  return KEY_NAMES[code] ?? null;
}

function accelerator(event: KeyboardEvent): string | null {
  // Plain typing keys cannot become a global shortcut.
  const key = keyName(event.code);
  if (!key) return null;
  const modifiers: string[] = [];
  if (event.ctrlKey) modifiers.push("Control");
  if (event.altKey) modifiers.push("Alt");
  if (event.shiftKey) modifiers.push("Shift");
  if (event.metaKey) modifiers.push(os === "macos" ? "Command" : "Super");
  return modifiers.length ? [...modifiers, key].join("+") : null;
}

// Serialize the native pause/save/resume calls. A blur or Escape must never
// resume an old registration after a successful save of a new shortcut.
let shortcutOperation = Promise.resolve();
let shortcutBusy = false;
let rightOptionCandidate = false;

function queueShortcut(action: () => Promise<void>) {
  shortcutOperation = shortcutOperation.then(action).catch((failure) => {
    shortcutError.textContent = errorMessage(failure);
  });
}

function clearRecording() {
  if (recording) {
    recording.classList.remove("recording");
    recording.textContent = recording === dictationKey && !recording.dataset.value
      ? "Record a combination"
      : keys(recording.dataset.value ?? "");
  }
  recording = null;
  rightOptionCandidate = false;
}

function startRecording(button: HTMLButtonElement) {
  if (shortcutBusy) return;
  clearRecording();
  recording = button;
  button.classList.add("recording");
  button.textContent = "Press keys · Esc cancels";
  shortcutError.textContent = "";
  shortcutBusy = true;
  queueShortcut(async () => {
    try {
      await invoke("suspend_shortcuts");
    } catch (failure) {
      clearRecording();
      render(await invoke<Overview>("resume_shortcuts"));
      throw failure;
    } finally {
      shortcutBusy = false;
    }
  });
}

function cancelRecording() {
  if (!recording) return;
  clearRecording();
  shortcutBusy = true;
  queueShortcut(async () => {
    try {
      render(await invoke<Overview>("resume_shortcuts"));
    } finally {
      shortcutBusy = false;
    }
  });
}

function saveShortcut(check: string, dictation: string) {
  clearRecording();
  shortcutBusy = true;
  queueShortcut(async () => {
    try {
      render(await invoke<Overview>("save_shortcuts", { check, dictation }));
    } catch (failure) {
      // The backend keeps the previous settings and restores registration.
      render(await invoke<Overview>("resume_shortcuts"));
      throw failure;
    } finally {
      shortcutBusy = false;
    }
  });
}

function acceptShortcut(button: HTMLButtonElement, value: string) {
  if (button === dictationKey) {
    saveDictationSettings(value, selectedDictationDuration());
    return;
  }
  const dictation = latestOverview?.settings.dictationShortcut ?? dictationKey.dataset.value ?? "";
  saveShortcut(button === checkKey ? value : (checkKey.dataset.value ?? ""), dictation);
}

for (const button of [checkKey, dictationKey]) {
  button.addEventListener("click", () => startRecording(button));
}

dictationShortcut.addEventListener("change", () => {
  dictationError.textContent = "";
  dictationKey.hidden = dictationShortcut.value !== "custom";
  if (dictationShortcut.value === "custom") {
    if (!dictationKey.dataset.value) dictationKey.textContent = "Record a combination";
    return;
  }
  saveDictationSettings(dictationShortcut.value, selectedDictationDuration());
});

dictationMaxDuration.addEventListener("change", () => {
  const shortcut = selectedDictationShortcut();
  if (!shortcut) {
    dictationError.textContent = "Record a custom shortcut before saving the recording limit.";
    if (latestOverview) dictationMaxDuration.value = String(latestOverview.settings.dictationMaxDurationMinutes);
    return;
  }
  saveDictationSettings(shortcut, selectedDictationDuration());
});

// Only explicit recording can change saved keys; Enter/Space that activates
// the button must not itself select a shortcut.
window.addEventListener("keydown", (event) => {
  if (!recording) return;
  if (event.key === "Escape") {
    event.preventDefault();
    cancelRecording();
    return;
  }
  if (event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) {
    cancelRecording();
    return;
  }
  event.preventDefault();
  if (shortcutBusy || event.repeat) return;
  if (recording === dictationKey && os === "macos" && event.code === "AltRight"
      && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    // Wait for release, so right Option can also be part of a combination.
    rightOptionCandidate = true;
    recording.textContent = "right Option";
    return;
  }
  rightOptionCandidate = false;
  const value = accelerator(event);
  if (value) {
    acceptShortcut(recording, value);
  } else if (!["Control", "Alt", "Shift", "Meta"].includes(event.key)) {
    shortcutError.textContent = "Hold Control, Alt or Command while you press the key.";
  }
}, true);

window.addEventListener("keyup", (event) => {
  if (recording && !shortcutBusy && rightOptionCandidate && event.code === "AltRight") {
    event.preventDefault();
    acceptShortcut(recording, "RightOption");
  }
}, true);

window.addEventListener("blur", cancelRecording);
resetShortcuts.addEventListener("click", () => {
  if (shortcutBusy) return;
  shortcutError.textContent = "";
  saveShortcut("Control+Alt+G", os === "macos" ? "RightCommand" : "Control+Alt+D");
});

// Coming back from System Settings should show a newly granted permission.
window.addEventListener("focus", () => {
  void invoke<Overview>("get_overview").then(render, () => undefined);
});

void listen<Overview>("overview", render);
void invoke<Overview>("get_overview").then(render);
void invoke<Overview>("refresh_account").then(render, () => undefined);
