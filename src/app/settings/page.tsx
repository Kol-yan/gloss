import type { Metadata } from "next";
import { SettingsPanel } from "@/components/provider-access";
import { ToolsSection } from "@/features/settings/tools-section";
import { CheckLanguagesSettings } from "@/features/settings/check-languages";
import { TranslationLanguageSettings } from "@/features/settings/translation-language";
import { TextPrivacySettings } from "@/features/settings/text-privacy";
import { SERVER_VERSION } from "@/server/version";
import { LocalModelSettings } from "@/features/settings/local-model";
import { UsageSettings } from "@/features/settings/usage-section";

export const metadata: Metadata = { title: "Settings" };

export default function SettingsPage() {
  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6 sm:py-10">
      <div className="flex min-w-0 flex-col gap-6 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-start lg:gap-8">
        <ToolsSection />
        <div className="flex min-w-0 flex-col gap-6">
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
