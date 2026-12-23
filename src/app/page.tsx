import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import { Landing } from "@/features/landing/landing";
import { getConfig, isDemoEnabled, isEmbeddedLocalModeActive } from "@/server/config";
import { LocalRoot } from "@/features/landing/local-root";

export const metadata: Metadata = {
  title: { absolute: "gloss" },
  description:
    "gloss checks your English as you type in the gloss editor and browser extension, and turns words from your own writing into short recall-and-use practice.",
};

// The switch is read at request time. With the demo on, "Check with gloss" links from the
// browser extension (text in the address fragment) still reach the editor.
async function ConfiguredLanding() {
  await connection();
  const config = getConfig();
  // The desktop engine serves this root on the learner's own computer: show
  // the way into the app pages instead of the public landing. gloss.li is
  // never embedded local mode, so it stays a landing elsewhere.
  if (isEmbeddedLocalModeActive(config)) return <LocalRoot />;
  return <Landing demo={isDemoEnabled(config)} />;
}

export default function HomePage() {
  return (
    <Suspense fallback={<Landing />}>
      <ConfiguredLanding />
    </Suspense>
  );
}
