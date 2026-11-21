export type ProviderIcon =
  | { kind: "logo"; file: string; variant: "color" | "monochrome" }
  | { kind: "tile"; glyph: string; small: boolean };

// A settings provider must have a deliberate local logo or letter-tile entry.
// The coverage test compares these keys with the provider catalog.
export const PROVIDER_ICONS: Readonly<Record<string, ProviderIcon>> = {
  groq: { kind: "logo", file: "groq.svg", variant: "monochrome" },
  openrouter: { kind: "logo", file: "openrouter.svg", variant: "monochrome" },
  meta: { kind: "logo", file: "meta.svg", variant: "monochrome" },
  soniox: { kind: "tile", glyph: "S", small: false },
  vercel: { kind: "logo", file: "vercel.svg", variant: "monochrome" },
  openai: { kind: "logo", file: "openai.svg", variant: "monochrome" },
  cerebras: { kind: "logo", file: "cerebras.svg", variant: "monochrome" },
  mistral: { kind: "logo", file: "mistral.svg", variant: "monochrome" },
  deepseek: { kind: "logo", file: "deepseek-color.svg", variant: "color" },
  "gemini-compatible": { kind: "logo", file: "gemini.svg", variant: "monochrome" },
  custom: { kind: "tile", glyph: "{ }", small: true },
};

export function providerIcon(provider: string): ProviderIcon {
  return PROVIDER_ICONS[provider] ?? { kind: "tile", glyph: provider.slice(0, 1).toUpperCase() || "?", small: false };
}
