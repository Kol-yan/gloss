import { BUILTIN_PROVIDER } from "../../src/shared/ai-settings";

export type ProviderIcon =
  | { kind: "logo"; file: string; variant: "color" | "monochrome" }
  | { kind: "tile"; glyph: string }
  // A line drawing for the person's own server, which has no brand.
  | { kind: "line"; icon: "computer" | "link" | "chip" };

// A settings provider must have a deliberate local logo, letter tile or line drawing.
// The coverage test compares these keys with the provider catalog.
export const PROVIDER_ICONS: Readonly<Record<string, ProviderIcon>> = {
  groq: { kind: "logo", file: "groq.svg", variant: "monochrome" },
  openrouter: { kind: "logo", file: "openrouter-color.svg", variant: "color" },
  meta: { kind: "logo", file: "meta-color.svg", variant: "color" },
  soniox: { kind: "tile", glyph: "S" },
  elevenlabs: { kind: "tile", glyph: "E" },
  vercel: { kind: "logo", file: "vercel.svg", variant: "monochrome" },
  openai: { kind: "logo", file: "openai.svg", variant: "monochrome" },
  cerebras: { kind: "logo", file: "cerebras-color.svg", variant: "color" },
  mistral: { kind: "logo", file: "mistral-color.svg", variant: "color" },
  deepseek: { kind: "logo", file: "deepseek-color.svg", variant: "color" },
  "gemini-compatible": { kind: "logo", file: "gemini-color.svg", variant: "color" },
  local: { kind: "line", icon: "computer" },
  custom: { kind: "line", icon: "link" },
};

// The models on this Mac are no provider, but stand in the same lists.
const MAC_ICON: ProviderIcon = { kind: "line", icon: "chip" };

export function providerIcon(provider: string): ProviderIcon {
  if (provider === BUILTIN_PROVIDER) return MAC_ICON;
  return PROVIDER_ICONS[provider] ?? { kind: "tile", glyph: provider.slice(0, 1).toUpperCase() || "?" };
}
