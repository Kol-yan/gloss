// The popup and the settings page look the way gloss for Mac is set to look.
// Without the app the stored value stays "system" and the browser decides.
import { extensionApi } from "./extension-api.mjs";

function show(appearance) {
  const root = document.documentElement;
  if (appearance === "light" || appearance === "dark") root.dataset.theme = appearance;
  else delete root.dataset.theme;
}

export function followAppearance(storage = extensionApi.api?.storage) {
  void Promise.resolve(storage?.local?.get({ appearance: "system" })).then((stored) => show(stored?.appearance)).catch(() => undefined);
  storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes.appearance) show(changes.appearance.newValue);
  });
}
