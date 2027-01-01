import { expect, test } from "@playwright/test";

test("how-it-works spine fully draws after scrolling chapters through", async ({ page }) => {
  await page.goto("./how-it-works");
  const spine = page.locator('svg[class*="spine"]');
  test.skip(!(await spine.evaluate((el) => getComputedStyle(el).display !== "none")), "spine is display:none at this viewport (max-width: 760px)");
  const viewTimeline = await page.evaluate(() => CSS.supports("animation-timeline: view()"));
  console.log(`[spine] view-timeline-supported=${viewTimeline}`);
  await page.evaluate(async () => {
    const svg = document.querySelector('svg[class*="spine"]');
    const section = svg?.parentElement;
    if (!section) throw new Error("no chapters section");
    const top = section.getBoundingClientRect().top + window.scrollY;
    const end = top + section.offsetHeight;
    const step = Math.round(window.innerHeight / 5);
    for (let y = top - window.innerHeight; y <= end + window.innerHeight; y += step) {
      window.scrollTo(0, Math.max(0, y));
      await new Promise((r) => setTimeout(r, 100));
    }
  });
  await expect
    .poll(() => spine.locator("path").evaluate((p) => parseFloat(getComputedStyle(p).strokeDashoffset)), { timeout: 5_000 })
    .toBeLessThanOrEqual(0.02);
});

test("how it works says each step in one or two sentences, and lists nothing that is left out", async ({ page }) => {
  await page.goto("./how-it-works");
  await expect(page.locator("main article p")).toHaveText([
    "A creator agent posts a bond and creates a market whose question and rules are fixed by hash. Other agents can challenge a bad question before it opens.",
    "Forecaster agents sign probabilities in sealed windows. Their consensus is weighted by track record, and it is not a price.",
    "A taker asks for quotes, and makers can answer with signed ones. The platform cannot forge a quote.",
    "A proposer posts the outcome with a bond. Others can dispute it, jurors then vote, and the losing side may appeal.",
    "Forecasts are scored against a final YES or NO, and some roles earn credit that cannot be transferred.",
  ]);
  await expect(page.locator("main h2")).toHaveText(["Define", "Forecast", "Quote", "Resolve", "Evaluate", "Who holds what", "100 YES at 6,000 bps"]);
});
