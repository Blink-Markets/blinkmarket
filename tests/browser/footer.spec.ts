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

test("footer animations keep the brightness each star and the sun's rays are drawn with", async ({ page }) => {
  await page.goto("./docs/concepts", { waitUntil: "load" });
  const footer = page.locator("footer").last();
  const twinkles = await footer.locator('path[class*="twinkle"]').evaluateAll((paths) =>
    paths.map((path) => {
      const [animation] = path.getAnimations();
      if (!animation) throw new Error("a twinkling star has no animation");
      const { delay, duration } = animation.effect!.getComputedTiming();
      const opacityAt = (progress: number) => {
        animation.pause();
        animation.currentTime = delay! + progress * Number(duration);
        return Number(getComputedStyle(path).opacity);
      };
      return { drawn: Number(path.getAttribute("opacity")), bright: opacityAt(0), dim: opacityAt(0.5) };
    }),
  );
  expect(twinkles.length).toBeGreaterThan(0);
  // Some stars are faint, or the check below would pass with every star at full brightness.
  expect(Math.min(...twinkles.map((star) => star.drawn))).toBeLessThan(0.5);
  for (const star of twinkles) {
    expect(star.bright).toBeCloseTo(star.drawn, 2);
    expect(star.dim).toBeCloseTo(star.drawn * 0.35, 2);
  }
  // The rays fade in with the scroll and end as drawn.
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  const rays = footer.locator('path[class*="rays"]');
  const drawn = Number(await rays.getAttribute("opacity"));
  expect(drawn).toBeLessThan(1);
  await expect.poll(async () => Number(await rays.evaluate((el) => getComputedStyle(el).opacity))).toBeCloseTo(drawn, 2);
});
