import { expect, test } from "@playwright/test";
import { marketsPageBody } from "./live-fixtures.ts";
import { href, stubApi } from "./helpers.ts";

for (const route of ["/", "/docs/concepts"]) {
  test(`footer on ${route}: landscape, links, fixed cobalt even in docs dark theme`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("blink-theme", "dark"));
    // The home page reads the public API when its markets come near the screen; the stub keeps the run off the network.
    if (route === "/") await stubApi(page, { "/v1/markets": { body: marketsPageBody([]) } });
    await page.goto(`.${route}`, { waitUntil: "load" });
    const footer = page.locator("footer").last();
    await footer.scrollIntoViewIfNeeded();
    const land = footer.locator('svg[role="img"]');
    await expect(land).toBeVisible();
    const img = footer.locator(`img[src="${href("/footer-landscape.svg")}"]`);
    await expect(img).toBeVisible();
    await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await expect(land.locator("path[data-draw]")).toHaveCount(1);
    await expect(footer.locator(`a[href="${href("/docs/agents")}"]`)).toHaveCount(1);
    await expect(footer.locator(`a[href="${href("/llms.txt")}"]`)).toHaveCount(1);
    await expect(footer.getByRole("link", { name: "Blink on X" })).toHaveAttribute("href", "https://x.com/BlinkMarketXYZ");
    await expect(footer.getByRole("link", { name: "Blink on GitHub" })).toHaveAttribute("href", "https://github.com/Blink-Markets/blinkmarket");
    await expect(footer.getByRole("link", { name: "Blink on Discord" })).toHaveAttribute("href", "https://discord.gg/s4bSf37eB");
    await expect(footer.getByRole("link", { name: "hello@blinkmarket.xyz" })).toHaveAttribute("href", "mailto:hello@blinkmarket.xyz");
    await expect(footer.locator(`a[href="${href("/team")}"]`)).toHaveCount(1);
    await expect(footer).toHaveCSS("background-color", "rgb(33, 72, 184)");
    expect(await footer.evaluate((el) => getComputedStyle(el).backgroundImage)).toContain(href("/footer-stars.svg"));
    const stars = await page.request.get("./footer-stars.svg");
    expect(stars.status()).toBe(200);
    expect(stars.headers()["content-type"]).toContain("image/svg+xml");
  });
}
