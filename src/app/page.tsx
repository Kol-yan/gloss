import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import { Landing } from "@/features/landing/landing";
import { getConfig, isDemoEnabled } from "@/server/config";

export const metadata: Metadata = {
  title: { absolute: "gloss" },
  description:
    "gloss checks your English as you type, everywhere, and turns the words you understand into words you use.",
};

// The switch is read at request time. With the demo on, "Check with gloss" links from the
// browser extension (text in the address fragment) still reach the editor.
async function ConfiguredLanding() {
  await connection();
  return <Landing demo={isDemoEnabled(getConfig())} />;
}

export default function HomePage() {
  return (
    <Suspense fallback={<Landing />}>
      <ConfiguredLanding />
    </Suspense>
  );
}
