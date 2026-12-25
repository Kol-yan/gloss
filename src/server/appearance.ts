import type { Appearance } from "@/shared/contracts";

// The look chosen in gloss for Mac. The app keeps the choice and tells its
// engine on every start and change, so nothing is stored here. The value sits
// on globalThis because each route is bundled on its own.
const holder = globalThis as typeof globalThis & { __glossAppearance?: Appearance };

export function readAppearance(): Appearance {
  return holder.__glossAppearance ?? "system";
}

export function setAppearance(appearance: Appearance): void {
  holder.__glossAppearance = appearance;
}
