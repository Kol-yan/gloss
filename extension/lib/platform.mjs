// gloss for Mac is the only gloss app. On any other system the extension must
// not ask the person to open or download it.

/** @param {any} runtime The browser's `runtime`. A browser that cannot tell counts as a Mac. */
export async function runsOnMac(runtime) {
  try {
    const os = (await runtime?.getPlatformInfo?.())?.os;
    return typeof os !== "string" || os === "mac";
  } catch {
    return true;
  }
}
