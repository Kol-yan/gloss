// The text check of the whole Mac app. It lives in the settings webview,
// because that window exists from launch to quit, but as its own script that
// runs before the settings script: a settings page that fails to start must
// never switch the check off. Nothing here may touch the page's elements.
import { invoke, listen } from "./bridge";
import { aiApi } from "./ai-api";
import { startAutomaticCheck, type CheckWorker } from "./automatic-check";

// Harper runs in a worker of this webview, the shared check pipeline decides
// what is published, and Rust keeps capture, positions and drawing.
export const automaticCheck = startAutomaticCheck({
  invoke,
  listen,
  createWorker: () =>
    new Worker(new URL("./local-checker.worker.ts", import.meta.url), { type: "module" }) as unknown as CheckWorker,
  readDictionary: () => aiApi.dictionary().then(({ words }) => words, () => null),
  modelLoading: () => invoke<boolean>("warm_writing_model"),
});

// "Add to dictionary" on a card: the app saved the word and sends the new list.
void listen<string[]>("dictionary-changed", (words) => automaticCheck.setDictionary(words)).catch(() => undefined);
