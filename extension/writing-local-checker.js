// The package build replaces this fallback with the bundled Harper checker.
// Source-tree extension tests stay deterministic without loading a WASM engine.
export async function handleLocalCheck() {
  return { ok: false, error: "unavailable" };
}

export function getHarperInitializationCount() {
  return 0;
}
