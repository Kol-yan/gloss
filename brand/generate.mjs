// One generator for every gloss logo file. The single source is brand/gloss-mark.svg
// (disc, pilcrow outline, colours, small-size glyph scale). This script reads it and
// writes the web, extension and desktop icon files, listed in OUTPUTS below.
//
//   node brand/generate.mjs          write every file
//   node brand/generate.mjs --check  exit 1 when a committed file differs
//
// The icon .icns and .ico containers are packed here (PNG entries), so the result
// does not depend on the operating system. tests/brand-assets.test.ts runs the same
// build and fails when a committed file differs from it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "..");

// ---- Read the master --------------------------------------------------------
const masterSvg = fs.readFileSync(path.join(here, "gloss-mark.svg"), "utf8");
const attr = (tag, name) => {
  const found = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  if (!found) throw new Error(`gloss-mark.svg: missing ${name}`);
  return found[1];
};
const rootTag = masterSvg.match(/<svg\b[^>]*>/)[0];
const discTag = masterSvg.match(/<circle\b[^>]*id="disc"[^>]*\/>/)[0];
const glyphTag = masterSvg.match(/<path\b[^>]*id="pilcrow"[^>]*\/>/)[0];
const VIEW = Number(attr(rootTag, "viewBox").split(/\s+/)[2]);
export const MASTER = {
  cx: Number(attr(discTag, "cx")),
  cy: Number(attr(discTag, "cy")),
  r: Number(attr(discTag, "r")),
  disc: attr(discTag, "fill"),
  glyph: attr(glyphTag, "fill"),
  glyphPath: attr(glyphTag, "d"),
  glyphTransform: attr(glyphTag, "transform"),
  smallGlyphScale: Number(attr(rootTag, "data-small-glyph-scale")),
};

// ---- Shared design tokens ----------------------------------------------------
const TOKENS = JSON.parse(fs.readFileSync(path.join(here, "tokens.json"), "utf8"));

// ---- Layout (sizes only; geometry and colours come from the master) ----------
export const LAYOUT = {
  plate: 824, // macOS grid: 824 plate on a 1024 canvas
  markOnPlate: 560, // disc diameter on the app icon canvas
  markOnPlateSmall: 680, // 16 and 32 px slots: a bigger disc
  smallBelow: 33, // pixel sizes up to this use the small-size glyph
  trayDisc: 860,
  trayRingWidth: 84,
  // Problem dot, as a share of the disc box.
  dot: { x: 0.74, y: 0.74, r: 0.19, ring: 0.035, fill: TOKENS.gradient.problemDot },
  storeInset: 16, // Chrome Web Store: 96 px icon with 16 px transparent padding on 128
};

// The master mark with its disc centred at (cx, cy) and diameter d.
function mark(cx, cy, d, { small = false } = {}) {
  const k = d / (2 * MASTER.r);
  const grow = small
    ? `translate(${MASTER.cx} ${MASTER.cy}) scale(${MASTER.smallGlyphScale}) translate(${-MASTER.cx} ${-MASTER.cy}) `
    : "";
  return (
    `<g transform="translate(${(cx - MASTER.cx * k).toFixed(2)} ${(cy - MASTER.cy * k).toFixed(2)}) scale(${k.toFixed(5)})">` +
    `<circle cx="${MASTER.cx}" cy="${MASTER.cy}" r="${MASTER.r}" fill="${MASTER.disc}"/>` +
    `<path d="${MASTER.glyphPath}" fill="${MASTER.glyph}" transform="${grow}${MASTER.glyphTransform}"/></g>`
  );
}

const svgDoc = (body, defs = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${VIEW} ${VIEW}">${defs ? `<defs>${defs}</defs>` : ""}${body}</svg>\n`;

// Round mark alone: full disc on the whole canvas.
const roundMark = ({ small }) => svgDoc(mark(VIEW / 2, VIEW / 2, VIEW, { small }));

// macOS plate (variant A): a near-white continuous-corner plate under the round mark.
function squirclePath(cx, cy, size, n = 5, steps = 720) {
  const a = size / 2;
  const pts = [];
  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * Math.PI * 2;
    const c = Math.cos(t);
    const s = Math.sin(t);
    pts.push(`${(cx + a * Math.sign(c) * Math.abs(c) ** (2 / n)).toFixed(2)} ${(cy + a * Math.sign(s) * Math.abs(s) ** (2 / n)).toFixed(2)}`);
  }
  return `M${pts.join("L")}Z`;
}
const PLATE = squirclePath(512, 512, LAYOUT.plate);
const APP_DEFS =
  `<linearGradient id="paper" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${TOKENS.gradient.plate[0]}"/><stop offset="1" stop-color="${TOKENS.gradient.plate[1]}"/></linearGradient>` +
  `<filter id="drop" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur in="SourceAlpha" stdDeviation="10"/><feOffset dy="10"/><feComponentTransfer><feFuncA type="linear" slope="0.22"/></feComponentTransfer><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>`;
const appIconSvg = ({ small }) =>
  svgDoc(
    `<g filter="url(#drop)"><path d="${PLATE}" fill="url(#paper)"/></g>` +
      `<path d="${PLATE}" fill="none" stroke="rgba(32,49,57,0.10)" stroke-width="2"/>` +
      mark(512, 512, small ? LAYOUT.markOnPlateSmall : LAYOUT.markOnPlate, { small }),
    APP_DEFS,
  );

// Menu bar template images: black plus alpha, macOS tints them.
// Both states use the one small drawing of the mark (pilcrow 70% of the disc), as in the 16 and 32 px icons.
function glyphAt() {
  const tr = LAYOUT.trayDisc / (2 * MASTER.r);
  return `<path d="${MASTER.glyphPath}" fill="#000" transform="translate(512 512) scale(${(tr * MASTER.smallGlyphScale).toFixed(5)}) translate(${-MASTER.cx} ${-MASTER.cy}) ${MASTER.glyphTransform}"/>`;
}
function traySvg({ active, problem }) {
  const R = LAYOUT.trayDisc / 2;
  const dotC = 1024 * 0.76;
  const dotR = 1024 * 0.15;
  const gap = problem ? `<circle cx="${dotC}" cy="${dotC}" r="${dotR + 40}" fill="#000"/>` : "";
  let body;
  if (active) {
    // Listening: a ring with the pilcrow solid inside. Idle is the opposite (solid disc, pilcrow cut out).
    body =
      `<mask id="m"><rect width="${VIEW}" height="${VIEW}" fill="#fff"/>${gap}</mask>` +
      `<g mask="url(#m)"><circle cx="512" cy="512" r="${R - LAYOUT.trayRingWidth / 2}" fill="none" stroke="#000" stroke-width="${LAYOUT.trayRingWidth}"/>` +
      `${glyphAt()}</g>`;
  } else {
    body =
      `<mask id="m"><rect width="${VIEW}" height="${VIEW}" fill="#fff"/>${glyphAt()}${gap}</mask>` +
      `<circle cx="512" cy="512" r="${R}" fill="#000" mask="url(#m)"/>`;
  }
  const dot = problem ? `<circle cx="${dotC}" cy="${dotC}" r="${dotR}" fill="#000"/>` : "";
  return svgDoc(body + dot);
}

// Extension toolbar icon: the round mark; the problem state adds an amber dot with a ring.
function extensionSvg({ small, problem, inset }) {
  const box = VIEW - 2 * inset;
  let body = mark(VIEW / 2, VIEW / 2, box, { small });
  if (problem) {
    const d = LAYOUT.dot;
    const cx = inset + box * d.x;
    const cy = inset + box * d.y;
    body +=
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(box * (d.r + d.ring)).toFixed(1)}" fill="${MASTER.glyph}"/>` +
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(box * d.r).toFixed(1)}" fill="${d.fill}"/>`;
  }
  return svgDoc(body);
}

// The pilcrow alone (extension panel and badge), in the mark white.
const glyphOnly = () =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60.5441 87.04"><path d="${MASTER.glyphPath}" fill="${MASTER.glyph}"/></svg>\n`;

// ---- Rendering ------------------------------------------------------------
async function png(svg, size) {
  // Rendered at 72 dpi (1024 px for the whole canvas) and scaled down. A higher density would be
  // written into the PNG as @2x metadata and macOS would then scale the icon a second time.
  return sharp(Buffer.from(svg), { density: 72 })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toBuffer();
}
const isSmall = (size) => size < LAYOUT.smallBelow;

function pack(type, entries) {
  // entries: array of [tag, Buffer]. icns: 'icns' + length + (tag + length + data)*; big-endian.
  const parts = entries.map(([tag, data]) => {
    const head = Buffer.alloc(8);
    head.write(tag, 0, "ascii");
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  });
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.write(type, 0, "ascii");
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

function ico(images) {
  // images: array of [size, pngBuffer]; PNG-compressed entries.
  const head = Buffer.alloc(6);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const dirs = [];
  for (const [size, data] of images) {
    const d = Buffer.alloc(16);
    d.writeUInt8(size >= 256 ? 0 : size, 0);
    d.writeUInt8(size >= 256 ? 0 : size, 1);
    d.writeUInt16LE(1, 4);
    d.writeUInt16LE(32, 6);
    d.writeUInt32LE(data.length, 8);
    d.writeUInt32LE(offset, 12);
    offset += data.length;
    dirs.push(d);
  }
  return Buffer.concat([head, ...dirs, ...images.map(([, data]) => data)]);
}

// The ten slots of an Apple icon: iconset file name, icns tag, pixel size. The 16 and 32 px slots
// and the 64 px slot (32 pt @2x, shown at 32 pt) hold the small drawing of the mark; the 4th field says so.
export const ICNS_SLOTS = [
  ["icon_16x16.png", "ic04", 16, true], ["icon_16x16@2x.png", "ic11", 32, true],
  ["icon_32x32.png", "ic05", 32, true], ["icon_32x32@2x.png", "ic12", 64, true],
  ["icon_128x128.png", "ic07", 128, false], ["icon_128x128@2x.png", "ic13", 256, false],
  ["icon_256x256.png", "ic08", 256, false], ["icon_256x256@2x.png", "ic14", 512, false],
  ["icon_512x512.png", "ic09", 512, false], ["icon_512x512@2x.png", "ic10", 1024, false],
];

// Packs the slots with Apple's iconutil (the tool the Mac build expects). Without it (not macOS)
// falls back to a plain PNG container: tests and --check compare the slots, not the bytes.
function packIcns(images) {
  if (process.platform === "darwin") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gloss-iconset-"));
    try {
      const set = path.join(dir, "icon.iconset");
      fs.mkdirSync(set);
      for (const [name, , size, small] of ICNS_SLOTS) fs.writeFileSync(path.join(set, name), images.get(`${size}:${small}`));
      const target = path.join(dir, "icon.icns");
      execFileSync("iconutil", ["-c", "icns", "-o", target, set]);
      return fs.readFileSync(target);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return pack("icns", ICNS_SLOTS.map(([, tag, size, small]) => [tag, images.get(`${size}:${small}`)]));
}

// Reads an .icns into [{ tag, size, rgba }] sorted by tag. Handles PNG slots and the ARGB slots
// (ic04, ic05) that iconutil writes for the 1x 16 and 32 px sizes.
export async function parseIcns(buffer) {
  if (buffer.toString("ascii", 0, 4) !== "icns") throw new Error("icns header: magic is not 'icns'");
  if (buffer.readUInt32BE(4) !== buffer.length) throw new Error("icns header: length differs from the file size");
  const slots = [];
  for (let at = 8; at < buffer.length; ) {
    const tag = buffer.toString("ascii", at, at + 4);
    if (at + 8 > buffer.length) throw new Error(`icns record at ${at}: header runs past the end of the file`);
    const length = buffer.readUInt32BE(at + 4);
    if (length < 8 || at + length > buffer.length) throw new Error(`icns record ${tag} at ${at}: length ${length} leaves the file`);
    const data = buffer.subarray(at + 8, at + length);
    at += length;
    if (tag === "info" || tag === "TOC ") continue;
    if (data.subarray(1, 4).toString("ascii") === "PNG") {
      const { data: rgba, info } = await sharp(data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      slots.push({ tag, size: info.width, rgba });
    } else if (data.toString("ascii", 0, 4) === "ARGB") {
      const size = tag === "ic04" ? 16 : 32;
      const total = size * size;
      const rgba = Buffer.alloc(total * 4);
      let pos = 4;
      for (const channel of [3, 0, 1, 2]) { // stored A, R, G, B
        let filled = 0;
        while (filled < total) {
          const b = data[pos++];
          if (b < 128) for (let i = 0; i < b + 1; i++) rgba[(filled++) * 4 + channel] = data[pos++];
          else { const v = data[pos++]; for (let i = 0; i < b - 125; i++) rgba[(filled++) * 4 + channel] = v; }
        }
      }
      slots.push({ tag, size, rgba });
    } else {
      slots.push({ tag, size: 0, rgba: Buffer.alloc(0) });
    }
  }
  return slots.sort((x, y) => x.tag.localeCompare(y.tag));
}

/** Largest channel difference between two icns files, or Infinity when their slot tags or sizes differ. */
export async function icnsDistance(a, b) {
  const x = await parseIcns(a);
  const y = await parseIcns(b);
  if (x.length !== y.length) return Infinity;
  let worst = 0;
  for (let i = 0; i < x.length; i++) {
    if (x[i].tag !== y[i].tag || x[i].size !== y[i].size || x[i].rgba.length !== y[i].rgba.length) return Infinity;
    for (let j = 0; j < x[i].rgba.length; j++) worst = Math.max(worst, Math.abs(x[i].rgba[j] - y[i].rgba[j]));
  }
  return worst;
}
const DESKTOP_PNGS = {
  "icon.png": 512, "32x32.png": 32, "64x64.png": 64, "128x128.png": 128, "128x128@2x.png": 256,
  "Square30x30Logo.png": 30, "Square44x44Logo.png": 44, "Square71x71Logo.png": 71, "Square89x89Logo.png": 89,
  "Square107x107Logo.png": 107, "Square142x142Logo.png": 142, "Square150x150Logo.png": 150,
  "Square284x284Logo.png": 284, "Square310x310Logo.png": 310, "StoreLogo.png": 50,
};
const EXTENSION_SIZES = [16, 32, 48, 128];

/** Builds every output: a Map of repository-relative path to string or Buffer. */
export async function buildAll() {
  const out = new Map();
  const put = (file, data) => out.set(file, data);

  // Vector files.
  put("public/brand-round.svg", roundMark({ small: false }));
  put("src/app/icon.svg", roundMark({ small: true }));
  put("desktop/public/brand/logo.svg", roundMark({ small: true }));
  put("desktop/src-tauri/icons/icon.svg", appIconSvg({ small: false }));
  put("extension/icons/brand-mark.svg", glyphOnly());
  put("extension/icons/gloss-mark.svg", roundMark({ small: false }));
  put("desktop/public/brand/pilcrow.svg", glyphOnly());

  // Mac app icon (variant A).
  const appBig = appIconSvg({ small: false });
  const appSmall = appIconSvg({ small: true });
  const appPng = (size) => png(isSmall(size) ? appSmall : appBig, size);
  const slotImages = new Map();
  for (const [, , size, small] of ICNS_SLOTS) {
    slotImages.set(`${size}:${small}`, await png(small ? appSmall : appBig, size));
  }
  put("desktop/src-tauri/icons/icon.icns", packIcns(slotImages));
  for (const [file, size] of Object.entries(DESKTOP_PNGS)) put(`desktop/src-tauri/icons/${file}`, await appPng(size));
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  put("desktop/src-tauri/icons/icon.ico", ico(await Promise.all(icoSizes.map(async (s) => [s, await appPng(s)]))));

  // Menu bar: four template images, 36 px.
  for (const [file, state] of Object.entries({
    "tray.png": { active: false, problem: false },
    "tray-active.png": { active: true, problem: false },
    "tray-problem.png": { active: false, problem: true },
    "tray-active-problem.png": { active: true, problem: true },
  })) {
    put(`desktop/src-tauri/icons/${file}`, await png(traySvg(state), 36));
  }

  // The idle one again, for the picture of the menu bar at the first launch.
  put("desktop/public/brand/menu-bar.svg", traySvg({ active: false, problem: false }));

  // Extension toolbar icons: 16, 32, 48 full disc; 128 has the store margin.
  for (const size of EXTENSION_SIZES) {
    for (const problem of [false, true]) {
      const inset = size === 128 ? (LAYOUT.storeInset * VIEW) / 128 : 0;
      const svg = extensionSvg({ small: isSmall(size), problem, inset });
      put(`extension/icons/icon-${problem ? "problem-" : ""}${size}.png`, await png(svg, size));
    }
  }

  // Website favicon.
  const fav = roundMark({ small: true });
  put("src/app/favicon.ico", ico(await Promise.all([16, 32, 48].map(async (s) => [s, await png(fav, s)]))));
  applyRegions(out);
  return out;
}

// ---- Token regions in the stylesheets ---------------------------------------
const COLOR_KEYS = Object.keys(TOKENS.color);
const WEB = { prefix: "--color-", file: "src/app/globals.css", indent: "  " };
const fill = (text, prefix) => text.replace(/\{([a-z-]+)\}/g, (_, key) => `var(${prefix}${key})`);
const colorLines = (prefix, keys, rename = {}) => keys.map((k) => `${prefix}${rename[k] ?? k}: ${TOKENS.color[k]};`);
const darkLines = (prefix, section = "colorDark", rename = {}) =>
  Object.entries(TOKENS[section]).map(([k, v]) => `${prefix}${rename[k] ?? k}: ${v};`);
const radiusLines = (prefix, keys) => keys.map((k) => `${prefix}${k}: ${TOKENS.radius[k]};`);
const spaceLines = () => Object.entries(TOKENS.space).map(([k, v]) => `--space-${k}: ${v};`);
const BASIC = ["paper", "card", "ink", "ink-muted", "line", "accent", "accent-strong", "accent-soft", "on-accent"];
// One line per group, as src/shared/suggestions/ui/styles.ts writes them.
const SUGGESTION_VARS = [
  [["surface", "--gs-surface"], ["border", "--gs-border"], ["hair", "--gs-hair"], ["ink", "--gs-ink"]],
  [["muted", "--gs-muted"], ["faint", "--gs-faint"], ["accent", "--gs-accent"], ["brand", "--gs-brand"]],
  [["fixBg", "--gs-fix-bg"], ["fixBgHover", "--gs-fix-bg-hover"], ["ins", "--gs-ins"], ["del", "--gs-del"], ["err", "--gs-err"]],
  [["underlineCheck", "--gs-u-check"], ["underlineAi", "--gs-u-ai"], ["underlineLearn", "--gs-u-learn"], ["underlineWait", "--gs-u-wait"]],
  [["kindCheck", "--gs-k-check"], ["kindAi", "--gs-k-ai"], ["kindLearn", "--gs-k-learn"]],
  [["onAccent", "--gs-on-accent"], ["accentHover", "--gs-accent-hover"], ["soft", "--gs-soft"], ["skeleton", "--gs-skeleton"], ["current", "--gs-current"]],
  [["warnBg", "--gs-warn-bg"], ["warn", "--gs-warn"], ["badge", "--gs-badge"], ["checking", "--gs-checking"], ["hint", "--gs-hint"], ["onHint", "--gs-on-hint"]],
  [["diffDel", "--gs-diff-del"], ["diffIns", "--gs-diff-ins"]],
];
const suggestionVars = (tokens) => SUGGESTION_VARS.map((group) => group.map(([key, name]) => `${name}: ${tokens[key]};`).join(" "));
const REGIONS = {
  "web-light": {
    file: WEB.file,
    indent: "  ",
    lines: () => [
      ...colorLines("--color-", COLOR_KEYS),
      `--font-sans: ${TOKENS.type.sans};`,
      `--font-mono: ${TOKENS.type.mono};`,
      ...radiusLines("--radius-", ["chip", "control", "field", "tile", "card"]),
      `--gradient-paper: ${fill(TOKENS.gradient.paper, WEB.prefix)};`,
      ...spaceLines(),
    ],
  },
  "web-system-dark": { file: WEB.file, indent: "    ", lines: () => darkLines("--color-") },
  "web-dark": { file: WEB.file, indent: "  ", lines: () => darkLines("--color-") },
  "desktop-light": {
    file: "desktop/src/styles.css",
    indent: "  ",
    lines: () => [
      ...colorLines("--", COLOR_KEYS),
      `--font-sans: ${TOKENS.type.sans};`,
      ...radiusLines("--radius-", ["chip", "control", "field", "tile", "card"]),
      `--gradient-paper: ${fill(TOKENS.gradient.paper, "--")};`,
      ...spaceLines(),
    ],
  },
  "desktop-dark": { file: "desktop/src/styles.css", indent: "    ", lines: () => darkLines("--", "colorDarkDesktop") },
  "popup-light": {
    file: "extension/popup.css",
    indent: "  ",
    lines: () => [`--font-sans: ${TOKENS.type.sans};`, ...colorLines("--", BASIC)],
  },
  "popup-system-dark": { file: "extension/popup.css", indent: "    ", lines: () => darkLines("--", "colorDarkPopup") },
  "popup-dark": { file: "extension/popup.css", indent: "  ", lines: () => darkLines("--", "colorDarkPopup") },
  "options-light": {
    file: "extension/options.css",
    indent: "  ",
    lines: () => [
      `--font-sans: ${TOKENS.type.sans};`,
      ...colorLines("--", BASIC, { card: "surface" }),
      ...radiusLines("--radius-", ["control"]),
      ...spaceLines(),
    ],
  },
  "options-system-dark": { file: "extension/options.css", indent: "    ", lines: () => darkLines("--", "colorDarkOptions", { card: "surface" }) },
  "options-dark": { file: "extension/options.css", indent: "  ", lines: () => darkLines("--", "colorDarkOptions", { card: "surface" }) },
  "suggestion-tokens": {
    file: "src/shared/suggestions/ui/styles.ts",
    indent: "  ",
    lines: () => Object.entries(TOKENS.suggestion).map(([k, v]) => `${k}: ${JSON.stringify(v)},`),
  },
  "suggestion-tokens-dark": {
    file: "src/shared/suggestions/ui/styles.ts",
    indent: "  ",
    lines: () => Object.entries(TOKENS.suggestionDark).map(([k, v]) => `${k}: ${JSON.stringify(v)},`),
  },
  "suggestion-vars": { file: "desktop/src/suggestion-ui.css", indent: "  ", lines: () => suggestionVars(TOKENS.suggestion) },
  "suggestion-vars-system-dark": { file: "desktop/src/suggestion-ui.css", indent: "    ", lines: () => suggestionVars(TOKENS.suggestionDark) },
  "suggestion-vars-dark": { file: "desktop/src/suggestion-ui.css", indent: "  ", lines: () => suggestionVars(TOKENS.suggestionDark) },
  "extension-ui-light": {
    file: "extension/content/ui.js",
    indent: "      ",
    lines: () => Object.entries(TOKENS.extensionUi).map(([k, v]) => `--g-${k}: ${v};`),
  },
  "extension-ui-dark": {
    file: "extension/content/ui.js",
    indent: "        ",
    lines: () => Object.entries(TOKENS.extensionUiDark).map(([k, v]) => `--g-${k}: ${v};`),
  },
};

function applyRegions(out) {
  const files = new Map();
  for (const [name, region] of Object.entries(REGIONS)) {
    const text = files.get(region.file) ?? fs.readFileSync(path.join(ROOT, region.file), "utf8");
    const begin = text.indexOf(`/* gloss-tokens:begin ${name} `);
    const endMark = `/* gloss-tokens:end ${name} */`;
    const end = text.indexOf(endMark);
    if (begin < 0 || end < begin) throw new Error(`${region.file}: missing token region ${name}`);
    const beginLineEnd = text.indexOf("\n", begin) + 1;
    const body = region.lines().map((line) => `${region.indent}${line}\n`).join("");
    files.set(region.file, text.slice(0, beginLineEnd) + body + text.slice(end - region.indent.length));
  }
  for (const [file, text] of files) out.set(file, text);
}

async function sameBytes(file, data) {
  const target = path.join(ROOT, file);
  if (!fs.existsSync(target)) return false;
  // iconutil's bytes are not promised to be stable: compare the slots (tag, size, pixels) instead.
  if (file.endsWith(".icns")) return (await icnsDistance(fs.readFileSync(target), data)) <= 2;
  return Buffer.compare(fs.readFileSync(target), Buffer.from(data)) === 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const built = await buildAll();
  let stale = 0;
  for (const [file, data] of built) {
    if (await sameBytes(file, data)) continue;
    stale++;
    if (!check) {
      fs.mkdirSync(path.dirname(path.join(ROOT, file)), { recursive: true });
      fs.writeFileSync(path.join(ROOT, file), data);
    }
  }
  console.log(`${check ? "stale" : "written"}: ${stale} of ${built.size} files`);
  if (check && stale) process.exit(1);
}
