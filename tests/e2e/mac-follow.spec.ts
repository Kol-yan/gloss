import { expect, test } from "@playwright/test";
import { EMBEDDED_SECRET, EMBEDDED_URL } from "./env";

// Pages of the engine inside gloss for Mac follow the app: the look chosen
// there, and the one dictionary it keeps.
test("the editor opened from the Mac app follows its appearance and joins its dictionary", async ({ browser, request }, testInfo) => {
  const headers = { "x-gloss-local-secret": EMBEDDED_SECRET, Origin: EMBEDDED_URL };
  const started = await request.post(`${EMBEDDED_URL}/api/access/local/desktop`, { headers, data: {} });
  expect(started.ok()).toBe(true);
  const cookie = (started.headersArray().find((header) => header.name.toLowerCase() === "set-cookie")?.value ?? "").split(";")[0];
  const app = { Origin: EMBEDDED_URL, Cookie: cookie };
  const look = async (appearance: string) => {
    expect((await request.post(`${EMBEDDED_URL}/api/ai-settings/appearance`, { headers: app, data: { appearance } })).ok()).toBe(true);
  };
  await request.post(`${EMBEDDED_URL}/api/ai-settings/dictionary`, { headers: app, data: { add: ["Figma"] } });
  await look("dark");

  const context = await browser.newContext({ colorScheme: "light" });
  try {
    const [name, ...value] = cookie.split("=");
    await context.addCookies([{ name, value: value.join("="), url: EMBEDDED_URL }]);
    await context.addInitScript(() => {
      if (!localStorage.getItem("gloss-personal-dictionary-v1")) localStorage.setItem("gloss-personal-dictionary-v1", '["Vercel"]');
    });
    const page = await context.newPage();
    const background = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--color-paper").trim());
    await page.goto(EMBEDDED_URL);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    expect(await background()).toBe("#14191b");

    // The next page starts dark: the choice is there before anything is asked.
    await page.route("**/api/ai-settings/appearance", (route) => route.abort());
    await page.reload({ waitUntil: "commit" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.unroute("**/api/ai-settings/appearance");
    for (const path of ["/", "/editor", "/practice", "/words"]) {
      for (const width of [920, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(`${EMBEDDED_URL}${path}`);
        await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
        await page.waitForTimeout(700);
        await page.screenshot({ path: testInfo.outputPath(`dark${path.replace("/", "-")}-${width}.png`) });
      }
    }

    // Changed in the app while the page is open.
    await look("light");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await look("system");
    await expect(page.locator("html")).not.toHaveAttribute("data-theme", /./u);

    // Both lists are one now, in the app and here.
    await page.goto(`${EMBEDDED_URL}/editor`);
    await expect.poll(async () => (await (await request.get(`${EMBEDDED_URL}/api/ai-settings/dictionary`, { headers: app })).json()).words)
      .toEqual(["Figma", "Vercel"]);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("gloss-personal-dictionary-v1"))).toBe('["Figma","Vercel"]');
  } finally {
    await look("system");
    await context.close();
  }
});
