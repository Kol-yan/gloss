// Keeps Harper WASM off the settings window's main thread.
import { checkLocalText, loadLocalChecker } from "./local-checker";
import type { Suggestion } from "../../src/shared/contracts";

type Request = { id: number; text: string };
type Response = Request & { suggestions: Suggestion[]; ok: boolean };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<Request>) => void) | null;
  postMessage: (message: Response | { ready: true }) => void;
};

scope.onmessage = async ({ data }) => {
  try {
    scope.postMessage({ ...data, suggestions: await checkLocalText(data.text), ok: true });
  } catch {
    scope.postMessage({ ...data, suggestions: [], ok: false });
  }
};

// The next text tries again and says when the checker cannot load.
void loadLocalChecker().then(() => scope.postMessage({ ready: true }), () => undefined);
