import { expect, test } from "@playwright/test";
import { marketsPageBody } from "./live-fixtures.ts";
import { scrollThrough, stubApi } from "./helpers.ts";

for (const route of ["/", "/how-it-works"]) {
  test(`scroll reveal completes on ${route}`, async ({ page }, info) => {
    // The home page reads the public API as it scrolls; the stub keeps the run off the network.
    if (route === "/") await stubApi(page, { "/v1/markets": { body: marketsPageBody([]) } });
    await page.goto(`.${route}`);
    const supportsViewTimeline = await page.evaluate(() => CSS.supports("animation-timeline: view()"));
    await scrollThrough(page);
    await page.waitForTimeout(1500);
    const state = await page.evaluate(() => ({
      fallback: document.documentElement.classList.contains("reveal-fallback"),
      total: document.querySelectorAll("[data-reveal]").length,
      hidden: Array.from(document.querySelectorAll("[data-reveal]"))
        // Elements that are not rendered at all (display: none — e.g. the
        // intentionally collapsed advantages on mobile) never intersect, so
        // the fallback reveal never marks them visible; they are out of
        // scope for this check, which covers displayed reveal content.
        .filter((el) => getComputedStyle(el).display !== "none")
        .filter((el) => Number(getComputedStyle(el).opacity) < 0.99)
        .map((el) => `${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""}`),
    }));
    info.annotations.push({
      type: "reveal-fallback",
      description: `${route}: fallback=${state.fallback} view-timeline-supported=${supportsViewTimeline} data-reveal=${state.total}`,
    });
    console.log(`[reveal] ${info.project.name} ${route}: reveal-fallback=${state.fallback} animation-timeline:view()=${supportsViewTimeline} elements=${state.total}`);
    expect(state.total).toBeGreaterThan(0);
    expect(state.hidden).toEqual([]);
  });
}
