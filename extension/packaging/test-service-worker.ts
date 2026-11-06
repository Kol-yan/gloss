import { getHarperInitializationCount, handleLocalCheck, type LocalCheckRequest } from "./harper-checker";

type TestRuntime = {
  onMessage: {
    addListener(listener: (message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => boolean | void): void;
  };
};
const runtime = (globalThis as typeof globalThis & { chrome?: { runtime?: TestRuntime } }).chrome?.runtime;
runtime?.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (!message || typeof message !== "object" || (message as { type?: unknown }).type !== "local-check") return false;
  void handleLocalCheck(message as LocalCheckRequest).then(
    (reply) => sendResponse({ ...reply, initializationCount: getHarperInitializationCount() }),
    () => sendResponse({ ok: false, error: "unavailable", initializationCount: getHarperInitializationCount() }),
  );
  return true;
});
