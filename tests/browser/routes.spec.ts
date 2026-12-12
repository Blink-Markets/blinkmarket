import { expect, test } from "@playwright/test";
import { MARKET_TITLE, liveRoutes } from "./live-fixtures.ts";
import { scrollThrough, stubApi, watchErrors } from "./helpers.ts";

const routes = ["/", "/markets", "/markets/sample-01", "/markets/sample-06", "/how-it-works", "/team", "/docs", "/docs/concepts", "/docs/roles", "/docs/forecaster", "/docs/agents", "/docs/api", "/docs/lifecycle", "/docs/architecture", "/markets/live/?id=7"];
const IGNORE = 'pre, .docs-table, [class*="tableWrap"], [class*="archScroll"], .docs-sketch-sheet, svg, [class*="iris"]';

for (const route of routes) {
  test(`route ${route}: 200, no errors, no horizontal overflow`, async ({ page }) => {
    const errors = watchErrors(page);
    // The live market page reads the public API; the stub keeps the run off the network.
    if (route.startsWith("/markets/live/")) await stubApi(page, liveRoutes());
    const res = await page.goto(`.${route}`, { waitUntil: "load" });
    expect(res?.status()).toBe(200);
    if (route.startsWith("/markets/live/")) await expect(page.getByRole("heading", { level: 1 })).toHaveText(MARKET_TITLE);
    await scrollThrough(page);
    const overflowing = await page.evaluate((ignore) => {
      const limit = window.innerWidth + 1;
      const out: string[] = [];
      for (const el of Array.from(document.body.querySelectorAll("*"))) {
        if (el.closest(ignore)) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.right > limit) out.push(`${el.tagName.toLowerCase()}.${String(el.getAttribute("class") ?? "")} right=${r.right.toFixed(1)}`);
      }
      return out.slice(0, 10);
    }, IGNORE);
    expect(overflowing, "elements beyond viewport width").toEqual([]);
    expect(errors).toEqual([]);
  });
}
