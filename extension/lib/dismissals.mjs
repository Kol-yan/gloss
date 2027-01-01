// Findings of the on-device checker the learner dismissed, so they stay
// dismissed after a reload, before and without a connection to gloss. AI
// suggestions are not here: the server remembers those decisions.
//
// Only a keyed hash is stored, never the words themselves. It covers the site,
// the fix and the few words before it, so the same fix elsewhere still shows.
import { extensionApi } from "./extension-api.mjs";

export const MAX_DISMISSED_FINDINGS = 2000;
// The words before a finding that tell one place in a text from another, and
// how far back they are looked for. The page sends exactly this much.
const LEAD_WORDS = 3;
export const LEAD_LENGTH = 80;
const MAX_ITEMS = 100;
const MAX_TEXT = 500;
const HASH = /^[a-f0-9]{32}$/;
const encoder = new TextEncoder();
let writeQueue = Promise.resolve();

const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

function listOf(stored) {
  if (!stored || typeof stored.salt !== "string" || !/^[a-f0-9]{64}$/.test(stored.salt) || !Array.isArray(stored.hashes)) return null;
  return { salt: stored.salt, hashes: stored.hashes.filter((hash) => HASH.test(hash)) };
}

// `earlier` is the list of another copy of the extension (lib/handover.mjs). Its
// marks were made with its own salt, so the two lists stay apart.
async function read(storage) {
  const stored = (await storage.get({ dismissedFindings: null }))?.dismissedFindings;
  const own = listOf(stored);
  return own && { ...own, earlier: listOf(stored.earlier) };
}

export function mergeDismissed(own, theirs) {
  const mine = listOf(own);
  const other = listOf(theirs);
  if (!mine) return other;
  // Asked twice: the marks of that copy are here already.
  if (other?.salt === mine.salt) return { ...mine, hashes: [...new Set([...other.hashes, ...mine.hashes])] };
  const earlier = other ?? listOf(own.earlier);
  return { ...mine, ...(earlier ? { earlier } : {}) };
}

async function hasher(salt, site) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(salt), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return async ({ category, original, replacement, lead }) => {
    const words = (lead.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).slice(-LEAD_WORDS);
    const data = encoder.encode(JSON.stringify([site, category, original, replacement, words]));
    return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, data)).slice(0, 16));
  };
}

function checkedItems(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ITEMS) return null;
  const valid = value.every((item) => item && ["category", "original", "replacement", "lead"]
    .every((name) => typeof item[name] === "string" && item[name].length <= MAX_TEXT));
  return valid ? value : null;
}

export function writeDismissedFindings(operation, value, site, storage = extensionApi.api?.storage?.local) {
  const items = checkedItems(value);
  if (!items || (operation !== "remember" && operation !== "forget")) return Promise.resolve({ ok: false, error: "invalid" });
  const task = writeQueue.then(async () => {
    try {
      const stored = await read(storage) ?? { salt: hex(crypto.getRandomValues(new Uint8Array(32))), hashes: [] };
      const hash = await hasher(stored.salt, site);
      const changed = new Set(await Promise.all(items.map(hash)));
      const rest = stored.hashes.filter((entry) => !changed.has(entry));
      const hashes = operation === "remember" ? [...rest, ...changed].slice(-MAX_DISMISSED_FINDINGS) : rest;
      let { earlier } = stored;
      if (earlier && operation === "forget") {
        const before = new Set(await Promise.all(items.map(await hasher(earlier.salt, site))));
        earlier = { ...earlier, hashes: earlier.hashes.filter((entry) => !before.has(entry)) };
      }
      await storage.set({ dismissedFindings: { salt: stored.salt, hashes, ...(earlier ? { earlier } : {}) } });
      return { ok: true };
    } catch {
      return { ok: false, error: "unavailable" };
    }
  });
  writeQueue = task.then(() => undefined);
  return task;
}

// Marks the findings dismissed before. A failure here never hides or loses a
// finding: the check then answers as if nothing had been dismissed. `before` is
// what stands before `text` in the field, when `text` is a part of a long one.
export async function markDismissedFindings(text, suggestions, site, storage = extensionApi.api?.storage?.local, before = "") {
  if (!suggestions.length) return suggestions;
  try {
    // A Dismiss just before a reload may still be on its way to storage.
    await writeQueue;
    const stored = await read(storage);
    const lists = await Promise.all([stored, stored?.earlier].filter((list) => list?.hashes.length)
      .map(async (list) => ({ known: new Set(list.hashes), hash: await hasher(list.salt, site) })));
    if (!lists.length) return suggestions;
    return await Promise.all(suggestions.map(async (suggestion) => {
      const lead = `${before}${text.slice(0, suggestion.start)}`.slice(-LEAD_LENGTH);
      // Many mistakes were filed under style before; a Dismiss from then counts.
      const older = suggestion.category === "error" ? [{ ...suggestion, lead, category: "style" }] : [];
      for (const finding of [{ ...suggestion, lead }, ...older]) {
        for (const { known, hash } of lists) {
          if (known.has(await hash(finding))) return { ...suggestion, dismissed: true };
        }
      }
      return suggestion;
    }));
  } catch {
    return suggestions;
  }
}
