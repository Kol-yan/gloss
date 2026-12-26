// Small things inside a sentence that are not its words: links, paths, names,
// ids and `inline code`.
// Runtime imports stay relative: the desktop build has no "@/" alias.
import { remembered } from "./remembered";

export type TextRange = { start: number; end: number };

// Things inside a sentence that are not words of it. No fix may change them.
const INLINE = new RegExp([
  "(?<!`)(`{1,3})(?!`)[^\\n]*?[^`\\n]\\1(?!`)",
  "\\b[a-z][a-z0-9+.-]{1,20}://[^\\s<>\"]+[^\\s<>\"'.,;:!?)\\]}]",
  "\\bwww\\.[^\\s<>\"]+[^\\s<>\"'.,;:!?)\\]}]",
  "(?<![\\w.+-])[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+",
  "</?[a-zA-Z][\\w:-]*(?:\\s[^<>\\n]*)?>|&(?:[a-z]{2,8}|#\\d{2,5});",
  "\\$\\{[^}\\n]*\\}|\\{\\{[^}\\n]*\\}\\}|%[sd]\\b",
  "\\$(?=[^$\\n]*[\\\\^_=])[^$\\n]+\\$|\\\\[a-zA-Z]+\\{[^}\\n]*\\}",
  "(?<![\\w/])(?:~|\\.{1,2})?/[\\w.@-]+(?:/[\\w.@-]+)+/?|(?<![\\w\\\\])[A-Z]:\\\\[^\\s]+",
  "(?<![\\w/.@-])[\\w.@-]+(?:/[\\w.@-]+)+\\.[a-z]\\w{0,4}\\b",
  "(?<!\\S)/[a-z][\\w-]*(?![\\w/])",
  "(?<![\\w&/])#[\\p{L}\\p{N}_]+|(?<![\\w.])@[\\w.-]*\\w(?:/[\\w.-]+)?",
  "(?<![\\w$.])[\\w$]+(?:\\.[\\w$]+)*\\(\\)",
  "(?<![\\w$.])(?=[\\w$.]*(?:\\w[._]\\w|[a-z][A-Z]))[\\w$.]+\\([^()\\n]{0,80}\\)",
  "(?<![\\p{L}\\p{N}_])[\\p{L}\\p{N}]+(?:_[\\p{L}\\p{N}]+)+\\b",
  "(?<![\\w.-])(?:[\\w-]+\\.){1,8}(?:com|org|net|io|dev|app|ai|co|edu|gov|li|js|mjs|cjs|jsx|ts|tsx|py|rb|rs|java|kt|swift|cpp|cs|php|html|css|scss|json|ya?ml|toml|ini|xml|csv|tsv|md|txt|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|svg|webp|mp[34]|zip|tar|gz|exe|dmg|log|sql|sh|env)\\b",
  "\\bv\\d+(?:\\.\\d+)*\\b|\\b\\d+\\.\\d+\\.\\d+[\\w.-]*",
  "\\b[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\\b|\\b(?=[a-f]*\\d)(?=\\d*[a-f])[0-9a-f]{7,64}\\b|\\b[\\p{L}_]+-\\d{3,}\\b",
  "(?<![\\w-])[A-Za-z0-9+/=_-]{40,}",
].join("|"), "gu");

/** Inline code, links, addresses, names and ids inside `text`, in order. */
export const inlineItems = remembered((text: string): readonly TextRange[] => {
  if (!/[^\p{L}\p{N}\s,!?'"\u2019]/u.test(text) && !/\d[a-f]|[a-f]\d|\S{40}|v\d/u.test(text)) return [];
  return Array.from(text.matchAll(INLINE), (match) => ({ start: match.index, end: match.index + match[0].length }));
});
