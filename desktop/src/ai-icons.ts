export type ProviderIcon =
  | { kind: "logo"; file: string; variant: "color" | "monochrome" }
  | { kind: "tile"; glyph: string; small: boolean };

// A settings provider must have a deliberate local logo or letter-tile entry.
// The coverage test compares these keys with the provider catalog.
export const PROVIDER_ICONS: Readonly<Record<string, ProviderIcon>> = {
  groq: { kind: "logo", file: "groq.svg", variant: "monochrome" },
  openrouter: { kind: "logo", file: "openrouter-color.svg", variant: "color" },
  meta: { kind: "logo", file: "meta-color.svg", variant: "color" },
  soniox: { kind: "tile", glyph: "S", small: false },
  elevenlabs: { kind: "tile", glyph: "E", small: false },
  vercel: { kind: "logo", file: "vercel.svg", variant: "monochrome" },
  openai: { kind: "logo", file: "openai.svg", variant: "monochrome" },
  cerebras: { kind: "logo", file: "cerebras-color.svg", variant: "color" },
  mistral: { kind: "logo", file: "mistral-color.svg", variant: "color" },
  deepseek: { kind: "logo", file: "deepseek-color.svg", variant: "color" },
  "gemini-compatible": { kind: "logo", file: "gemini-color.svg", variant: "color" },
  local: { kind: "tile", glyph: "L", small: false },
  custom: { kind: "tile", glyph: "{ }", small: true },
};

export function providerIcon(provider: string): ProviderIcon {
  return PROVIDER_ICONS[provider] ?? { kind: "tile", glyph: provider.slice(0, 1).toUpperCase() || "?", small: false };
}
