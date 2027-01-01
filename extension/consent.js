// The question of the first start: nothing on a page is read before "Turn on
// checks". The answer is the browser switch itself (`checksEnabled`); "Not now"
// stores nothing and leaves checks off. Either answer closes this tab.
import { extensionApi } from "./lib/extension-api.mjs";
import { REPLACED } from "./lib/status.mjs";
import { followAppearance } from "./lib/theme.mjs";

const ext = extensionApi.api;
const turnOn = document.getElementById("turn-on");
const problem = document.getElementById("problem");
followAppearance();

let closing = false;

async function close() {
  if (closing) return;
  closing = true;
  try {
    const own = await ext.tabs.getCurrent();
    // Closing the only tab would close the window, and with it the browser.
    if ((await ext.tabs.query({ windowId: own.windowId })).length === 1) await ext.tabs.create({ windowId: own.windowId });
    await ext.tabs.remove(own.id);
  } catch {
    closing = false;
  }
}

turnOn.addEventListener("click", async () => {
  turnOn.disabled = true;
  problem.textContent = "";
  const answer = await ext.runtime.sendMessage({ type: "settings.write", patch: { checksEnabled: true } }).catch(() => null);
  turnOn.disabled = false;
  if (answer?.ok) await close();
  else problem.textContent = answer?.error === "replaced" ? REPLACED : "The setting could not be saved. Please try again.";
});
document.getElementById("not-now").addEventListener("click", () => void close());

// Checks were turned on in the toolbar menu or in Settings: nothing is left to ask.
ext.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.checksEnabled?.newValue === true) void close();
});
void ext.storage.local.get({ checksEnabled: false }).then((stored) => { if (stored.checksEnabled === true) void close(); });
