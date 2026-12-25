import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import { FollowMacAppearance } from "@/features/appearance/follow-mac";
import { Landing } from "@/features/landing/landing";
import { getConfig, isDemoEnabled, isEmbeddedLocalModeActive } from "@/server/config";
import { LocalRoot } from "@/features/landing/local-root";

export const metadata: Metadata = {
  title: { absolute: "gloss — English grammar checker and vocabulary practice for Mac and Chrome" },
  description:
    "For people who write in English as a second language. gloss checks your English as you type, on your Mac and in Chrome, and turns words from your own writing into practice.",
};

// The switch is read at request time. With the demo on, "Check with gloss" links from the
// browser extension (text in the address fragment) still reach the editor.
async function ConfiguredLanding() {
  await connection();
  const config = getConfig();
  // The desktop engine serves this root on the learner's own computer: show
  // the way into the app pages instead of the public landing. gloss.li is
  // never embedded local mode, so it stays a landing elsewhere.
  if (isEmbeddedLocalModeActive(config)) return <><FollowMacAppearance known /><LocalRoot /></>;
  return <Landing demo={isDemoEnabled(config)} />;
}

export default function HomePage() {
  return (
    <Suspense fallback={<Landing />}>
      <ConfiguredLanding />
    </Suspense>
  );
}
