import type { Metadata, Viewport } from "next";
import { AppHeader } from "@/components/app-header";
import { AccessBootstrap } from "@/components/workspace-access";
import { resolveMetadataBase } from "@/lib/public-url";
import { FollowMacAppearance } from "@/features/appearance/follow-mac";
import { APPEARANCE_SCRIPT } from "@/features/appearance/theme";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: resolveMetadataBase(),
  title: { default: "gloss", template: "%s · gloss" },
  description: "Check your English writing, then practice the words you want to use.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  colorScheme: "light dark",
  // Keeps the practice buttons above the on-screen keyboard where the browser supports it.
  interactiveWidget: "resizes-content",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // The script below may set data-theme before React starts.
    <html lang="en" className="antialiased" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: APPEARANCE_SCRIPT }} />
      </head>
      <body className="flex h-dvh flex-col">
        <a
          href="#content"
          className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded-full focus:bg-card focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:shadow-card"
        >
          Skip to content
        </a>
        <AppHeader />
        <AccessBootstrap />
        <FollowMacAppearance />
        {/* scrollbar-gutter: on My words a short tab keeps the place of a long one where scrollbars take room. */}
        {/* relative: hidden screen-reader text stays inside this scroller, or it gives the page a second scrollbar */}
        <main id="content" className="relative min-h-0 flex-1 overflow-y-auto has-[#my-words-panel]:[scrollbar-gutter:stable]">
          {children}
        </main>
      </body>
    </html>
  );
}
