import type { Metadata } from "next";
import { NotReady } from "@/features/download/not-ready";

export const metadata: Metadata = {
  title: "Download",
  robots: { index: false, follow: false },
};

export default function NotReadyExtensionPage() {
  return <NotReady product="extension" />;
}
