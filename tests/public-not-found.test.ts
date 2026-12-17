import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

let pathname = "/pricing";
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));

import { AppHeader } from "@/components/app-header";
import { isPublicPath } from "@/lib/public-paths";

describe("public header on unknown addresses", () => {
  it("shows only the logo link on a mistyped address", () => {
    for (const path of ["/pricing", "/nope/deeper", "/editors"]) {
      pathname = path;
      const html = renderToStaticMarkup(createElement(AppHeader));
      expect(html).toContain('aria-label="gloss, home"');
      expect(html).not.toMatch(/Editor|Practice|My words|Settings|nav/);
    }
  });

  it("keeps the demo navigation on demo pages", () => {
    pathname = "/editor";
    expect(renderToStaticMarkup(createElement(AppHeader))).toContain("Practice");
  });

  it("treats everything except the demo pages as public", () => {
    expect(isPublicPath("/pricing")).toBe(true);
    expect(isPublicPath("/settings")).toBe(false);
  });
});
