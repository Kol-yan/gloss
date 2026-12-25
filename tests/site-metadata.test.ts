import { afterEach, describe, expect, it, vi } from "vitest";
import { metadata } from "@/app/page";
import robots from "@/app/robots";
import sitemap from "@/app/sitemap";
import { isPublicPath } from "@/lib/public-paths";

vi.mock("next/server", () => ({ connection: async () => undefined }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));

afterEach(() => vi.unstubAllEnvs());

describe("site metadata", () => {
  it("says in the title and the description what gloss is", () => {
    expect(metadata.title).toEqual({ absolute: "gloss — English grammar checker and vocabulary practice for Mac and Chrome" });
    expect(metadata.description).toMatch(/^For everyone who writes in English\. /);
  });

  it("lists only public pages, under the configured address", async () => {
    vi.stubEnv("GLOSSY_PUBLIC_URL", "https://example.org");
    const urls = (await sitemap()).map((entry) => entry.url);
    expect(urls).toEqual(["https://example.org/", "https://example.org/install", "https://example.org/privacy"]);
    for (const url of urls) expect(isPublicPath(new URL(url).pathname)).toBe(true);
    expect((await robots()).sitemap).toBe("https://example.org/sitemap.xml");
  });
});
