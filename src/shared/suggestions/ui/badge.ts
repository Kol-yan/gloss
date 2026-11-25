// The round field badge with a suggestion count, shared by the browser
// extension widget and the Mac badge window. The renderer only touches the
// elements it is given, so it works inside the extension shadow root and in
// a Tauri webview alike. Colours follow the web app tokens.

export const BADGE_CSS = [
  ".gloss-badge { display: grid; place-items: center; width: 28px; height: 28px; padding: 0;",
  "  border-radius: 50%; cursor: pointer; color: #0d7a72; background: #fffdf9; border: 2px solid #0d7a72; }",
  ".gloss-badge.has-count { border-color: #b42318; }",
  ".gloss-badge.scanning { border-color: #8a9aa0; animation: gloss-badge-pulse 1.2s ease-in-out infinite; }",
  ".gloss-badge.unavailable { border-color: #8a9aa0; color: #8a9aa0; cursor: default; }",
  "@keyframes gloss-badge-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }",
  ".gloss-badge svg { display: block; }",
  ".gloss-badge .count { font-size: 13px; font-weight: 700; line-height: 1; color: #b42318; }",
].join("\n");

/** What the gray badge says where an app does not let gloss read its text
 * (the Mac app's level C). No other text is shown there. */
export const NO_TEXT_LABEL = "No text available";

/** Fill of the brand mark: teal normally, gray on the unavailable badge. */
export const BADGE_MARK_FILL = "#0d7a72";
export const BADGE_MARK_FILL_UNAVAILABLE = "#8a9aa0";

export const BADGE_BRAND_MARK_PATH =
  "M35.5841 69.1198V48.6398H32.0001C28.501 48.64 24.875 48.17 21.12 47.232C17.451 46.208 13.995 44.714 " +
  "10.752 42.752C7.595 40.704 4.992 38.144 2.944 35.072C0.981412 31.9144 0 28.2024 0 23.9358C0 19.4984 " +
  "0.938745 15.7864 2.81608 12.7998C4.69341 9.72776 7.16808 7.2531 10.2401 5.37576C13.3974 3.49843 " +
  "16.8534 2.13309 20.6081 1.27976C24.4481 0.42643 28.2454 0 32.0001 0H60.5441V4.47976H51.8401L50.9441 " +
  "5.37576V64.3838L35.5841 69.1198ZM27.7761 87.0398C23.9361 87.0398 20.6507 86.3571 17.9201 84.9918C15.1894 " +
  "83.5411 13.0987 81.7064 11.6481 79.4878C10.2827 77.2691 9.60008 74.9224 9.60008 72.4478C9.60008 69.5464 " +
  "10.4534 67.2851 12.1601 65.6638C13.8667 63.9571 15.8721 63.1038 18.1761 63.1038C20.4801 63.1038 22.4001 " +
  "63.9144 23.9361 65.5358C25.5574 67.0718 26.3681 68.9918 26.3681 71.2958C26.3681 73.5998 25.5574 75.5624 " +
  "23.9361 77.1838C22.3147 78.7198 20.3947 79.4878 18.1761 79.4878C17.1521 79.4878 16.2561 79.1891 15.4881 " +
  "78.5918C14.7201 77.9944 14.1227 77.3118 13.6961 76.5438C13.2694 75.6904 12.9707 74.9224 12.8001 " +
  "74.2398H16.6401C16.9814 75.2638 17.4934 76.4158 18.1761 77.6958C18.9441 78.8904 19.9681 79.9571 21.2481 " +
  "80.8958C22.5281 81.7491 24.1494 82.1758 26.1121 82.1758C28.5014 82.1758 30.6774 81.1944 32.6401 " +
  "79.2318C34.6027 77.2691 35.5841 73.8984 35.5841 69.1198L50.9441 64.3838C50.944 68.821 50.219 72.533 " +
  "48.768 75.52C47.403 78.421 45.568 80.725 43.264 82.432C40.96 84.138 38.443 85.333 35.712 86.016C33.067 " +
  "86.698 30.421 87.04 27.776 87.04Z";

// Module-local, so the default below never reads a re-bound `exports`.
const DRAG_THRESHOLD = 4;

/** Drag distance in points below which a press is a click, not a drag. */
export const BADGE_DRAG_THRESHOLD = DRAG_THRESHOLD;

/** The drag offset between press and release points, or null for a click.
 * Returns whole points; a press that barely moves is a click, not a drag. */
export function badgeDragDelta(
  start: { x: number; y: number },
  end: { x: number; y: number },
  threshold = DRAG_THRESHOLD,
): { dx: number; dy: number } | null {
  const dx = Math.round(end.x - start.x);
  const dy = Math.round(end.y - start.y);
  if (Math.abs(dx) < threshold && Math.abs(dy) < threshold) return null;
  return { dx, dy };
}

export type BadgeElements = {
  widget: {
    classList: { add(name: string): void; remove(name: string): void };
    setAttribute(name: string, value: string): void;
  };
  showCount(total: number): void;
  showBrand(markSvg: string): void;
  clearOverlays(): void;
};

export type BadgeState = {
  total: number;
  scanning: boolean;
  accessibleName: string;
};

/** The badge state the renderer draws: ring, count and announcement. */
export function badgeState(total: number, scanning: boolean, accessibleName: string): BadgeState {
  return { total, scanning, accessibleName };
}

/** Applies the ring state and announcement to the badge button. The caller
 * owns the count glyph versus brand mark swap through the callbacks. */
export function renderBadge(elements: BadgeElements, state: BadgeState, brandMarkSvg: string): void {
  const { widget } = elements;
  if (state.total > 0) widget.classList.add("has-count");
  else widget.classList.remove("has-count");
  if (state.scanning) widget.classList.add("scanning");
  else widget.classList.remove("scanning");
  elements.clearOverlays();
  if (state.total > 0) elements.showCount(state.total);
  else elements.showBrand(brandMarkSvg);
  widget.setAttribute("aria-label", state.accessibleName);
}
