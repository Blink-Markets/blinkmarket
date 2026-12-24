import { expect, test } from "@playwright/test";
import { marketsPageBody } from "./live-fixtures.ts";
import { scrollThrough, stubApi } from "./helpers.ts";

for (const route of ["/", "/how-it-works"]) {
  test(`scroll reveal completes on ${route}`, async ({ page }, info) => {
    // The home page reads the public API as it scrolls; the stub keeps the run off the network.
    if (route === "/") await stubApi(page, { "/v1/markets": { body: marketsPageBody([]) } });
    await page.goto(`.${route}`);
    const supportsViewTimeline = await page.evaluate(() => CSS.supports("animation-timeline: view()"));
    // Without view timelines a script does the reveal: it must be running before the page scrolls,
    // or everything still reads as visible only because nothing has been hidden yet.
    if (!supportsViewTimeline) await expect(page.locator("html")).toHaveClass(/(^|\s)reveal-fallback(\s|$)/);
    await scrollThrough(page);
    const read = () =>
      page.evaluate(() => {
        const fallback = document.documentElement.classList.contains("reveal-fallback");
        return {
          fallback,
          total: document.querySelectorAll("[data-reveal]").length,
          hidden: Array.from(document.querySelectorAll("[data-reveal]"))
            // Elements that are not rendered at all (display: none — e.g. the
            // intentionally collapsed advantages on mobile) never intersect, so
            // the fallback reveal never marks them visible; they are out of
            // scope for this check, which covers displayed reveal content.
            .filter((el) => getComputedStyle(el).display !== "none")
            // With the script, an element it has not marked is not revealed, even while its
            // opacity is still on the way down to the hidden state.
            .filter((el) => Number(getComputedStyle(el).opacity) < 0.99 || (fallback && !el.hasAttribute("data-visible")))
            .map((el) => `${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""}`),
        };
      });
    // The reveals are transitions and scroll-driven animations: wait until they have finished.
    await expect.poll(async () => (await read()).hidden).toEqual([]);
    const state = await read();
    info.annotations.push({
      type: "reveal-fallback",
      description: `${route}: fallback=${state.fallback} view-timeline-supported=${supportsViewTimeline} data-reveal=${state.total}`,
    });
    console.log(`[reveal] ${info.project.name} ${route}: reveal-fallback=${state.fallback} animation-timeline:view()=${supportsViewTimeline} elements=${state.total}`);
    expect(state.total).toBeGreaterThan(0);
    // The poll waits for as long as a reveal takes, so its time is bounded from the styles: at most
    // 1.5 s from coming into view, the time this check has always given it (the styles say 0.7 s).
    // With view timelines the reveal follows the scroll position and has no duration to bound.
    if (!supportsViewTimeline) {
      const slow = await page.evaluate((limit) => {
        const values = (list: string) => list.split(",").map((value) => value.trim());
        return Array.from(document.querySelectorAll("[data-reveal]"))
          .filter((el) => getComputedStyle(el).display !== "none")
          .flatMap((el) => {
            const style = getComputedStyle(el);
            const durations = values(style.transitionDuration);
            const delays = values(style.transitionDelay);
            return values(style.transitionProperty).flatMap((property, i) => {
              if (!["opacity", "clip-path", "all"].includes(property)) return [];
              // A shorter list of times repeats over the properties.
              const seconds = parseFloat(durations[i % durations.length]!) + parseFloat(delays[i % delays.length]!);
              return seconds <= limit ? [] : [`${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""} ${property} ${seconds}s`];
            });
          });
      }, 1.5);
      expect(slow).toEqual([]);
    }
  });
}
