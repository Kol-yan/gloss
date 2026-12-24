import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import { NotReady } from "@/features/download/not-ready";
import { findDownload } from "@/server/releases/latest";

export const metadata: Metadata = {
  title: "Download",
  robots: { index: false, follow: false },
};

async function NotReadyContent() {
  await connection();
  return <NotReady product="extension" download={await findDownload("extension")} />;
}

export default function NotReadyExtensionPage() {
  return (
    <Suspense fallback={<NotReady product="extension" />}>
      <NotReadyContent />
    </Suspense>
  );
}
