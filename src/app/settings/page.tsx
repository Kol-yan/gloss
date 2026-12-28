import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import { SettingsPanel } from "@/components/provider-access";
import { ToolsSection } from "@/features/settings/tools-section";
import { CheckLanguagesSettings } from "@/features/settings/check-languages";
import { TranslationLanguageSettings } from "@/features/settings/translation-language";
import { TextPrivacySettings } from "@/features/settings/text-privacy";
import { getConfig, isEmbeddedLocalModeActive } from "@/server/config";
import { SERVER_VERSION } from "@/server/version";
import { LocalModelSettings } from "@/features/settings/local-model";
import { UsageSettings } from "@/features/settings/usage-section";

export const metadata: Metadata = { title: "Settings" };

// Inside the Mac app (the embedded engine) the tools block, which only invites
// people to install the app and the extension, is not shown.
async function ConfiguredTools() {
  await connection();
  return isEmbeddedLocalModeActive(getConfig()) ? null : <ToolsSection />;
}

export default function SettingsPage() {
  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6 sm:py-10">
      <div className="flex min-w-0 flex-col gap-6 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-start lg:gap-8">
        <Suspense fallback={null}>
          <ConfiguredTools />
        </Suspense>
        {/* Without the tools block this column is alone, and takes the whole width. */}
        <div className="flex min-w-0 flex-col gap-6 lg:only:col-span-2">
          <SettingsPanel />
          <LocalModelSettings />
          <CheckLanguagesSettings />
          <TranslationLanguageSettings />
          <UsageSettings />
          <TextPrivacySettings />
          <p className="mx-auto w-full max-w-xl px-1 text-xs text-ink-muted">Server version {SERVER_VERSION}</p>
        </div>
      </div>
    </div>
  );
}
