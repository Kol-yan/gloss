import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import InstallPage from "@/app/install/page";
import { NotReady } from "@/features/download/not-ready";

describe("install page", () => {
  const html = renderToStaticMarkup(createElement(InstallPage));

  it("gives the Mac steps, the quarantine command and both permissions", () => {
    expect(html).toContain("xattr -dr com.apple.quarantine /Applications/gloss.app");
    expect(html).toContain("Open Anyway");
    expect(html).toContain("<strong>Accessibility</strong>");
    expect(html).toContain("<strong>Microphone</strong>");
    expect(html).toContain('href="/download/mac"');
    expect(html).toContain("Mac with Apple silicon (M1 or newer); there is no Intel build");
  });

  it("gives the extension steps for loading it by hand", () => {
    expect(html).toContain("chrome://extensions");
    expect(html).toContain("Developer mode");
    expect(html).toContain("Load unpacked");
    expect(html).toContain('href="/download/extension"');
    expect(html).toContain("Firefox: an unsigned preview");
    expect(html).toContain("If a part has no published");
  });

  it("says AI suggestions and My words need the Mac app or a server", () => {
    expect(html).toMatch(/AI suggestions and My words need the[\s\S]*Mac app[\s\S]*to be running/);
    expect(html).toContain("on-device checks only");
  });

  it("says which features need a key and where the web app runs", () => {
    expect(html).toContain("add a provider key in Settings → Providers");
    expect(html).toContain('href="https://github.com/Kol-yan/gloss#run-it-locally"');
  });

  it("links nowhere into the hosted demo", () => {
    expect(html).not.toMatch(/href="\/(onboarding|editor|practice|settings)/);
  });
});

describe("not-ready pages", () => {
  it("say how to get each product now", () => {
    const mac = renderToStaticMarkup(createElement(NotReady, { product: "mac", download: { status: "none" } }));
    expect(mac).toContain("The Mac app is not published yet");
    expect(mac).toContain("desktop/README.md");
    const extension = renderToStaticMarkup(createElement(NotReady, { product: "extension", download: { status: "none" } }));
    expect(extension).toContain("The extension is not published yet");
    expect(extension).toContain("#browser-extension");
  });

  it("exist only for the two products, so any other address is a real 404", () => {
    const dir = join(process.cwd(), "src/app/download/not-ready");
    expect(readdirSync(dir).sort()).toEqual(["extension", "mac"]);
  });
});
