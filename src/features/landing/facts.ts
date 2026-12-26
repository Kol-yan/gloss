// Facts the landing and the install page share, so the two never disagree.
export const GITHUB = "https://github.com/Kol-yan/gloss";
/** Updates, removal, permissions and problems: docs/help.md. */
export const HELP = `${GITHUB}/blob/main/docs/help.md`;
export const STAGE = "early alpha";
// The limit comes from the Node runtime inside the app (desktop/scripts/bundle-engine.mjs):
// its Mach-O header asks for macOS 13.5. Check it again when that Node version changes.
export const MACOS_MINIMUM = "13.5";
