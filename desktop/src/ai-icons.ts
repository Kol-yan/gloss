// Provider icons. Every provider is shown as a coloured monogram tile: the
// letters are plain text, so no brand artwork is shipped. The colours live in
// styles.css as `.logo.p-<provider>`.

export interface ProviderIcon {
  // Letters inside the tile.
  glyph: string;
  // A smaller type size for two-letter and symbol glyphs.
  small: boolean;
}

const ICONS: Record<string, ProviderIcon> = {
  groq: { glyph: "g", small: false },
  openrouter: { glyph: "OR", small: true },
  meta: { glyph: "M", small: false },
  soniox: { glyph: "S", small: false },
  vercel: { glyph: "\u25B2", small: true },
  openai: { glyph: "\u25CE", small: false },
  cerebras: { glyph: "C", small: false },
  mistral: { glyph: "M", small: false },
  deepseek: { glyph: "D", small: false },
  "gemini-compatible": { glyph: "G", small: false },
  custom: { glyph: "{ }", small: true },
};

export function providerIcon(provider: string): ProviderIcon {
  return ICONS[provider] ?? { glyph: provider.slice(0, 1).toUpperCase() || "?", small: false };
}
