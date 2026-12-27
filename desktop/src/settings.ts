import { byId, errorMessage, invoke, listen } from "./bridge";
import { aiApi } from "./ai-api";
import { renderCheckLanguages } from "./check-languages";
import { automaticCheck } from "./checker";
import { renderDisabledPrograms } from "./disabled-programs";
import {
  learningJournalExportFailureMessage,
  learningJournalExportMessage,
  learningJournalImportFailureMessage,
  learningJournalImportMessage,
} from "./learning-journal";
import { accessLine, accessSectionTip, checkAsYouTypeNote, extensionLinkLabel, permissionView, shortcutProblemRows, updateNote, versionDetails, versionLine, windowNotice } from "./general-view";
import { createLoginSwitch } from "./login-switch";
import { createDictionaryPage } from "./dictionary-page";
import { markSection } from "./section-dots";
import { installTips } from "./tips";
import { statusLineFor, statusRowHtml, type StatusLineModel } from "../../src/shared/suggestions/ui/status-line";
import type { Overview } from "./types";
import type { ForgetTextsResponse } from "../../src/shared/contracts";

const checkKey = byId<HTMLElement>("check-key");
const changeCheckKey = byId<HTMLButtonElement>("change-check-key");
const checkWaiting = byId<HTMLElement>("check-waiting");
const dictationKey = byId<HTMLButtonElement>("dictation-key");
const dictationShortcut = byId<HTMLSelectElement>("dictation-shortcut");
const dictationMaxDuration = byId<HTMLSelectElement>("dictation-max-duration");
const dictationAbout = byId<HTMLElement>("dictation-about");
const dictationAboutText = byId<HTMLElement>("dictation-about-text");
const dictationLength = byId<HTMLElement>("dictation-length");
const dictationEnabled = byId<HTMLInputElement>("dictation-enabled");
const dictationSwitchProblem = byId<HTMLElement>("dictation-switch-problem");
const dictationProblem = byId<HTMLElement>("dictation-problem");
const durationProblem = byId<HTMLElement>("duration-problem");
const checkProblem = byId<HTMLElement>("check-problem");
const resetShortcuts = byId<HTMLButtonElement>("reset-shortcuts");
const checkAsYouType = byId<HTMLInputElement>("check-as-you-type");
const disabledPrograms = byId<HTMLDivElement>("disabled-programs");
const disabledProgramsError = byId<HTMLParagraphElement>("disabled-programs-error");
const accessibilityProblem = byId<HTMLElement>("accessibility-problem");
const accessibilityAllowed = byId<HTMLElement>("accessibility-allowed");
const accessibilityAbout = byId<HTMLElement>("accessibility-about");
const accessibilityAboutText = byId<HTMLElement>("accessibility-about-text");
const microphone = byId<HTMLButtonElement>("microphone");
const microphoneProblem = byId<HTMLElement>("microphone-problem");
const microphoneAbout = byId<HTMLElement>("microphone-about");
const microphoneRow = byId<HTMLElement>("microphone-row");
const microphoneAllowed = byId<HTMLElement>("microphone-allowed");
const microphoneNotAsked = byId<HTMLElement>("microphone-not-asked");
const permissionsCard = byId<HTMLElement>("permissions");
const extensionLink = byId<HTMLElement>("extension-link");
const checkAsYouTypeNoteEl = byId<HTMLElement>("check-as-you-type-note");
const accessibilityRow = byId<HTMLElement>("accessibility-row");
const generalMain = byId<HTMLElement>("general-main");
const keyLive = byId<HTMLElement>("key-live");
const windowStatus = byId<HTMLElement>("window-status");
const server = byId<HTMLInputElement>("server");
const copyServer = byId<HTMLButtonElement>("copy-server");
const version = byId<HTMLElement>("version");
const copyVersion = byId<HTMLButtonElement>("copy-version");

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

const updatesRow = byId<HTMLElement>("updates-row");
const updatesNote = byId<HTMLElement>("updates-note");
const updatesError = byId<HTMLElement>("updates-error");
const checkForUpdates = byId<HTMLInputElement>("check-for-updates");
const login = createLoginSwitch({
  row: byId<HTMLElement>("login-row"),
  input: byId<HTMLInputElement>("open-at-login"),
  toggle: byId<HTMLElement>("login-toggle"),
  problem: byId<HTMLElement>("login-problem"),
});

const appearance = byId<HTMLElement>("appearance");
const appearanceProblem = byId<HTMLElement>("appearance-problem");
// Dictation without a key: "Start dictation" in the menu still works.
const DICTATION_OFF = "Off";

let os = "";
let latestOverview: Overview | null = null;
// The key field that is recording a new key.
let recording: HTMLElement | null = null;
// A list that is not saved yet, and whether a save is running.
let wantedPrograms: string[] | null = null;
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

// Every problem on these pages is the shared status line in its own row.
function showProblem(host: HTMLElement, line: StatusLineModel | null): void {
  const html = line ? statusRowHtml(line) : "";
  // An unchanged line stays, so its open "?" and the focus stay too.
  if (host.dataset.line !== html) {
    host.dataset.line = html;
    host.innerHTML = html;
  }
  host.toggleAttribute("hidden", line === null);
}

function onProblemAction(host: HTMLElement, run: () => void): void {
  host.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("[data-status-action]")) run();
  });
}

// A change on Shortcuts that was refused. The saved keys stay as they were.
type ShortcutRow = "check" | "dictation" | "duration";
let refusedChange: { row: ShortcutRow; reason: string; retry: (() => void) | null } | null = null;
let accessibilitySettingsFailed = false;

function refuse(row: ShortcutRow, reason: string, retry: (() => void) | null = null) {
  refusedChange = { row, reason, retry };
  renderShortcutProblems();
}

function renderShortcutProblems() {
  const broken = latestOverview ? shortcutProblemRows(latestOverview) : [];
  const lineFor = (row: ShortcutRow): StatusLineModel | null => {
    if (refusedChange?.row === row) {
      const line = statusLineFor({ kind: "not_saved", reason: refusedChange.reason });
      return line && !refusedChange.retry ? { ...line, action: { id: "change-shortcut", label: "Change" } } : line;
    }
    return row !== "duration" && broken.includes(row)
      ? statusLineFor({ kind: "shortcut_not_working", reason: latestOverview?.shortcutError ?? "" }) : null;
  };
  const checkLine = lineFor("check");
  showProblem(checkProblem, checkLine);
  // The problem brings its own "Change".
  changeCheckKey.toggleAttribute("hidden", checkLine !== null);
  showProblem(dictationProblem, lineFor("dictation"));
  showProblem(durationProblem, lineFor("duration"));
  markSection("shortcuts", broken.length > 0);
}

// Without a key there is no length to limit here. A combination of the
// person's own says what it needs behind the "?".
function showDictationChoice() {
  const choice = dictationShortcut.value;
  dictationKey.hidden = choice !== "custom";
  dictationLength.toggleAttribute("hidden", choice === DICTATION_OFF);
  const about = "Tap to start or stop, or hold while speaking.";
  const text = choice === "custom" ? `${about} A combination needs ${os === "macos" ? "\u2303, \u2325 or \u2318" : "Ctrl or Alt"} and one more key.` : about;
  dictationAbout.setAttribute("aria-label", text);
  dictationAboutText.textContent = text;
}

// Access stands second, and first while something is missing. The card moves
// only when that changes, so a focused control inside it stays put.
let accessFirst = false;
function placeAccess(first: boolean) {
  if (first === accessFirst) return;
  accessFirst = first;
  if (first) generalMain.before(permissionsCard);
  else generalMain.after(permissionsCard);
}

// Two quick changes are saved one after the other, the last one wins.
async function saveDisabledPrograms(programs: string[]): Promise<void> {
  wantedPrograms = programs;
  if (savingDisabledPrograms) return;
  savingDisabledPrograms = true;
  try {
    while (wantedPrograms) {
      const next: string[] = wantedPrograms;
      const overview = await invoke<Overview>("save_disabled_programs", { programs: next });
      if (wantedPrograms !== next) continue;
      wantedPrograms = null;
      render(overview);
    }
  } catch (failure) {
    wantedPrograms = null;
    if (latestOverview) render(latestOverview);
    disabledProgramsError.textContent = errorMessage(failure);
  } finally {
    savingDisabledPrograms = false;
  }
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
  const dictationOff = overview.settings.dictationShortcut === DICTATION_OFF;
  for (const option of dictationShortcut.options) {
    if (option.value !== "custom" && option.value !== DICTATION_OFF) {
      option.disabled = !mac;
      option.hidden = !mac;
    }
  }
  dictationShortcut.value = dictationOff || (isPhysicalKey && mac) ? overview.settings.dictationShortcut : "custom";
  dictationKey.dataset.value = isPhysicalKey || dictationOff ? "" : overview.settings.dictationShortcut;
  showDictationChoice();
  if (!recording) {
    checkKey.textContent = keys(overview.settings.checkShortcut);
    dictationKey.textContent = dictationKey.dataset.value
      ? keys(dictationKey.dataset.value)
      : "Record a combination";
  }
  dictationEnabled.checked = !dictationOff;
  if (!dictationOff) showProblem(dictationSwitchProblem, null);
  const look = overview.settings.appearance ?? "system";
  for (const choice of appearance.querySelectorAll<HTMLInputElement>("input")) choice.checked = choice.value === look;
  dictationMaxDuration.value = String(overview.settings.dictationMaxDurationMinutes);
  renderShortcutProblems();
  showProblem(windowStatus, windowNotice(overview));
  server.value = overview.settings.serverUrl;
  const link = extensionLinkLabel(overview.extensionLink);
  if (extensionLink.textContent !== link) extensionLink.textContent = link;
  // The whole address shows, never cut: the field is as wide as its text.
  server.style.width = `calc(${server.value.length}ch + 2px)`;
  // The permission rows are macOS-specific; elsewhere the system asks itself.
  // A missing permission says so in its own row, with the way to allow it.
  const allowed = permission.accessibility === "allowed";
  if (allowed) accessibilitySettingsFailed = false;
  accessibilityRow.toggleAttribute("hidden", !mac);
  accessibilityAllowed.toggleAttribute("hidden", !allowed);
  showProblem(accessibilityProblem, accessLine(overview, accessibilitySettingsFailed));
  const sectionTip = accessSectionTip(overview.accessSection);
  accessibilityAbout.setAttribute("aria-label", sectionTip);
  accessibilityAboutText.textContent = sectionTip;
  const mic = permission.microphone;
  // Without a dictation key nobody is asked for the microphone here. "Start
  // dictation" in the menu asks by itself when it is used.
  microphoneRow.toggleAttribute("hidden", !mac || mic === "none" || dictationOff);
  microphoneAllowed.toggleAttribute("hidden", mic !== "allowed");
  microphoneNotAsked.toggleAttribute("hidden", mic !== "notAsked");
  microphone.toggleAttribute("hidden", mic !== "unknown");
  // The problem brings its own "?"; the row keeps one.
  microphoneAbout.toggleAttribute("hidden", mic === "off");
  showProblem(microphoneProblem, mac && mic === "off" && !dictationOff ? statusLineFor({ kind: "permission_off", permission: "microphone" }) : null);
  permissionsCard.toggleAttribute("hidden", !mac);
  // Access to some apps can be the person's own choice: the row says it, and
  // no red dot stays on the page for it.
  const accessMissing = mac && (permission.accessibility === "off" || (mic === "off" && !dictationOff));
  markSection("general", accessMissing);
  placeAccess(accessMissing);
  updatesRow.toggleAttribute("hidden", !mac);
  checkForUpdates.checked = overview.settings.checkForUpdates !== false;
  updatesNote.textContent = updateNote(overview);
  keyLive.hidden = !overview.account.shortcutPressed;
  // Checking as you type needs the same Accessibility permission anyway.
  checkAsYouType.checked = overview.settings.checkAsYouType;
  checkAsYouTypeNoteEl.textContent = checkAsYouTypeNote(overview);
  checkAsYouTypeNoteEl.toggleAttribute("hidden", checkAsYouTypeNoteEl.textContent === "");
  renderDisabledPrograms({
    container: disabledPrograms,
    disabledPrograms: wantedPrograms ?? overview.settings.disabledPrograms,
    currentProgram: overview.currentProgram,
    availablePrograms: overview.availablePrograms,
    // Only macOS can say which name a program from the folder runs under.
    chooseProgram: mac ? () => invoke<string | null>("choose_app") : undefined,
    onProblem: (failure) => {
      disabledProgramsError.textContent = failure === null ? "" : errorMessage(failure);
    },
    onChange: (programs) => void saveDisabledPrograms(programs),
  });
  checkAsYouType.closest(".setting-row")?.toggleAttribute("hidden", !mac);
  version.textContent = versionLine(overview);
  // The check shortcut cannot read other apps before macOS allows it.
  checkWaiting.toggleAttribute("hidden", !mac || permission.accessibility !== "off");
}

// Languages to check. The server keeps them, so a change made in the browser
// shows up here the next time this window is in front.
const checkLanguages = byId<HTMLElement>("check-languages");
const checkLanguagesError = byId<HTMLParagraphElement>("check-languages-error");
let savedLanguages: string[] | null = null;
let languagesBusy = false;

function showCheckLanguages() {
  renderCheckLanguages(checkLanguages, savedLanguages ?? [], languagesBusy || savedLanguages === null, (next) => {
    return syncCheckLanguages(next);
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

// "Keep keys and card numbers out of AI". The server keeps it, like the
// languages; until it answers, the switch shows the default and is not active.
const keepSecrets = byId<HTMLInputElement>("keep-secrets");
const keepSecretsProblem = byId<HTMLElement>("keep-secrets-problem");
let savedKeepSecrets: boolean | null = null;
let keepSecretsBusy = false;

async function syncKeepSecrets(next?: boolean) {
  if (keepSecretsBusy) return;
  keepSecretsBusy = true;
  keepSecrets.disabled = true;
  if (next !== undefined) showProblem(keepSecretsProblem, null);
  try {
    savedKeepSecrets = (await (next === undefined ? aiApi.privateText() : aiApi.savePrivateText(next))).keepSecrets;
    if (next !== undefined) automaticCheck.settingsChanged();
  } catch {
    // Starting up is not an error: the switch is read again when the app answers.
    if (next !== undefined) showProblem(keepSecretsProblem, statusLineFor({ kind: "not_saved", reason: "The switch did not change." }));
  } finally {
    keepSecretsBusy = false;
    keepSecrets.checked = savedKeepSecrets ?? true;
    keepSecrets.disabled = savedKeepSecrets === null;
  }
}

keepSecrets.addEventListener("change", () => void syncKeepSecrets(keepSecrets.checked));
void syncKeepSecrets();
window.addEventListener("focus", () => void syncKeepSecrets());
void listen<null>("engine-ready", () => void syncKeepSecrets());

// A word added in the browser or on a card shows up here too.
const dictionaryPage = createDictionaryPage({
  form: byId<HTMLFormElement>("dictionary-form"),
  input: byId<HTMLInputElement>("dictionary-word"),
  list: byId<HTMLElement>("dictionary-words"),
  empty: byId<HTMLElement>("dictionary-empty"),
  problem: byId<HTMLElement>("dictionary-problem"),
  load: () => aiApi.dictionary(),
  change: (change) => aiApi.changeDictionary(change),
  onWords: (words) => automaticCheck.setDictionary(words),
});
void dictionaryPage.refresh();
window.addEventListener("focus", () => void dictionaryPage.refresh());
void listen<null>("engine-ready", () => void dictionaryPage.refresh());
void listen<string[]>("dictionary-changed", (words) => dictionaryPage.show(words));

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

function saveDictationSettings(dictation: string, maxDurationMinutes: number, row: ShortcutRow = "dictation") {
  if (shortcutBusy) return;
  clearRecording();
  shortcutBusy = true;
  refusedChange = null;
  dictationShortcut.disabled = true;
  dictationKey.disabled = true;
  dictationMaxDuration.disabled = true;
  const previous = latestOverview;
  queueShortcut(async () => {
    try {
      render(await invoke<Overview>("save_dictation_settings", { dictation, maxDurationMinutes }));
    } catch (failure) {
      if (previous) render(previous);
      refuse(row, errorMessage(failure), () => saveDictationSettings(dictation, maxDurationMinutes, row));
    } finally {
      shortcutBusy = false;
      dictationShortcut.disabled = false;
      dictationKey.disabled = false;
      dictationMaxDuration.disabled = false;
    }
  });
}

onProblemAction(accessibilityProblem, () => {
  void invoke<Overview>("allow_access").then((overview) => {
    accessibilitySettingsFailed = false;
    render(overview);
  }, () => {
    accessibilitySettingsFailed = true;
    if (latestOverview) render(latestOverview);
  });
});
microphone.addEventListener("click", () => void invoke("open_microphone_settings"));
onProblemAction(microphoneProblem, () => void invoke("open_microphone_settings"));
windowStatus.addEventListener("click", (event) => {
  const action = (event.target as HTMLElement).closest<HTMLElement>("[data-status-action]")?.dataset.statusAction;
  if (action === "open-update") void invoke("open_app_link", { link: "update" }).catch(() => undefined);
  else if (action) void invoke<Overview>("refresh_account").then(render, () => undefined);
});
onProblemAction(checkProblem, () => refusedChange?.row === "check" && refusedChange.retry ? refusedChange.retry() : startRecording(checkKey));
onProblemAction(dictationProblem, () => {
  if (refusedChange?.row === "dictation" && refusedChange.retry) refusedChange.retry();
  else if (dictationKey.hidden) dictationShortcut.focus();
  else startRecording(dictationKey);
});
onProblemAction(durationProblem, () => refusedChange?.retry ? refusedChange.retry() : openShortcutControl(dictationShortcut));
openEditor.addEventListener("click", () => void invoke("open_editor"));
const copySigninLink = byId<HTMLButtonElement>("copy-signin-link");
const practiceStatus = byId<HTMLElement>("practice-status");
const signinLinkError = byId<HTMLElement>("signin-link-error");
let linkCopiedTimer = 0;
// Success needs no line: the browser window shows itself, and the copy button
// says "Copied". Only a failure is written under its row.
async function runRowAction(button: HTMLButtonElement, problem: HTMLElement, command: string, args?: Record<string, unknown>): Promise<boolean> {
  button.disabled = true;
  problem.textContent = "";
  try {
    await invoke(command, args);
    return true;
  } catch (failure) {
    problem.textContent = errorMessage(failure);
    return false;
  } finally {
    button.disabled = false;
  }
}
openPractice.addEventListener("click", () => void runRowAction(openPractice, practiceStatus, "open_practice"));
for (const [id, problem, link] of [
  ["open-help", "help-error", "help"], ["report-problem", "help-error", "reportProblem"], ["show-logs", "logs-error", "logs"],
] as const) {
  const button = byId<HTMLButtonElement>(id);
  button.addEventListener("click", () => void runRowAction(button, byId<HTMLElement>(problem), "open_app_link", { link }));
}
copySigninLink.addEventListener("click", async () => {
  if (!(await runRowAction(copySigninLink, signinLinkError, "copy_practice_signin_link"))) return;
  copySigninLink.textContent = "Copied";
  window.clearTimeout(linkCopiedTimer);
  linkCopiedTimer = window.setTimeout(() => {
    copySigninLink.textContent = "Copy sign-in link";
  }, 1500);
});

// Keys are chosen only on the Shortcuts page.
function openShortcutControl(control: HTMLElement) {
  document.querySelector<HTMLButtonElement>('[data-nav="shortcuts"]')?.click();
  control.focus();
}

// The switch gives back the key that was there before; the app remembers it.
// A key that another program took meanwhile is chosen anew in Shortcuts.
dictationEnabled.addEventListener("change", () => {
  if (shortcutBusy) {
    dictationEnabled.checked = !dictationEnabled.checked;
    return;
  }
  const enabled = dictationEnabled.checked;
  clearRecording();
  refusedChange = null;
  showProblem(dictationSwitchProblem, null);
  shortcutBusy = true;
  queueShortcut(async () => {
    try {
      render(await invoke<Overview>("set_dictation_enabled", { enabled }));
    } catch (failure) {
      if (latestOverview) render(latestOverview);
      const line = statusLineFor({ kind: "not_saved", reason: errorMessage(failure) });
      showProblem(dictationSwitchProblem, line && { ...line, action: { id: "change-shortcut", label: "Change" } });
    } finally {
      shortcutBusy = false;
    }
  });
});
onProblemAction(dictationSwitchProblem, () => {
  showProblem(dictationSwitchProblem, null);
  openShortcutControl(dictationShortcut);
});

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

installTips();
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
  void invoke<Overview>("set_check_as_you_type", { enabled: checkAsYouType.checked }).then(render, () => undefined);
});

let appearanceWanted: string | null = null;
function saveAppearance(value: string) {
  appearanceWanted = value;
  showProblem(appearanceProblem, null);
  void invoke<Overview>("set_appearance", { appearance: value }).then(render, (failure) => {
    if (latestOverview) render(latestOverview);
    showProblem(appearanceProblem, statusLineFor({ kind: "not_saved", reason: errorMessage(failure) }));
  });
}
appearance.addEventListener("change", (event) => saveAppearance((event.target as HTMLInputElement).value));
onProblemAction(appearanceProblem, () => { if (appearanceWanted) saveAppearance(appearanceWanted); });

checkForUpdates.addEventListener("change", () => {
  updatesError.textContent = "";
  void invoke<Overview>("set_check_for_updates", { enabled: checkForUpdates.checked }).then(render, (failure) => {
    if (latestOverview) render(latestOverview);
    updatesError.textContent = errorMessage(failure);
  });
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

function queueShortcut(action: () => Promise<void>, row: ShortcutRow = "check", retry: (() => void) | null = null) {
  shortcutOperation = shortcutOperation.then(action).catch((failure) => {
    refuse(row, errorMessage(failure), retry);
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

function startRecording(button: HTMLElement) {
  if (shortcutBusy) return;
  clearRecording();
  recording = button;
  button.classList.add("recording");
  button.textContent = "Press keys · Esc cancels";
  refusedChange = null;
  renderShortcutProblems();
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
  }, button === dictationKey ? "dictation" : "check");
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

function acceptShortcut(button: HTMLElement, value: string) {
  if (button === dictationKey) {
    saveDictationSettings(value, selectedDictationDuration());
    return;
  }
  const dictation = latestOverview?.settings.dictationShortcut ?? dictationKey.dataset.value ?? "";
  saveShortcut(button === checkKey ? value : (checkKey.dataset.value ?? ""), dictation);
}

changeCheckKey.addEventListener("click", () => startRecording(checkKey));
dictationKey.addEventListener("click", () => startRecording(dictationKey));

dictationShortcut.addEventListener("change", () => {
  refusedChange = null;
  renderShortcutProblems();
  showDictationChoice();
  if (dictationShortcut.value === "custom") {
    if (!dictationKey.dataset.value) dictationKey.textContent = "Record a combination";
    return;
  }
  saveDictationSettings(dictationShortcut.value, selectedDictationDuration());
});

dictationMaxDuration.addEventListener("change", () => {
  const shortcut = selectedDictationShortcut();
  if (!shortcut) {
    refuse("duration", "Record a custom shortcut before saving the recording limit.");
    if (latestOverview) dictationMaxDuration.value = String(latestOverview.settings.dictationMaxDurationMinutes);
    return;
  }
  saveDictationSettings(shortcut, selectedDictationDuration(), "duration");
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
    recording.textContent = os === "macos" ? "Add ⌃, ⌥ or ⌘" : "Add Ctrl or Alt";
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
  refusedChange = null;
  saveShortcut("Control+Alt+G", os === "macos" ? "RightCommand" : "Control+Alt+D");
});

// "Open at login" can be changed in System Settings as well.
window.addEventListener("focus", () => void login.refresh());
void login.refresh();

// Coming back from System Settings should show a newly granted permission.
window.addEventListener("focus", () => {
  void invoke<Overview>("get_overview").then(render, () => undefined);
});

void listen<Overview>("overview", render);
void invoke<Overview>("get_overview").then(render);
void invoke<Overview>("refresh_account").then(render, () => undefined);
