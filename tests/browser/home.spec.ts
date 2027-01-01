import { expect, test, type Locator, type Page } from "@playwright/test";
import { advantages } from "../../apps/web/content/advantages.ts";
import { FOR_AGENTS, FOR_PEOPLE } from "../../apps/web/content/positioning.ts";
import { batchBody, batchItem, listItem, marketsPageBody, marketsRoute } from "./live-fixtures.ts";
import { href, stubApi } from "./helpers.ts";

// The testnet markets section reads the public API when it comes near the screen; the stub keeps every
// test that scrolls off the network. A test of the section stubs its own answers, which take over.
test.beforeEach(async ({ page }) => {
  await stubApi(page, { "/v1/markets": { body: marketsPageBody([]) } });
});

test("home hero headline and trail", async ({ page }) => {
  await page.goto("./");
  const hero = page.locator("section").filter({ has: page.getByRole("heading", { level: 1 }) });
  await expect(page.getByRole("heading", { level: 1 })).toHaveAccessibleName("every forecast leaves a trail");
  await expect(hero.getByText(FOR_PEOPLE, { exact: true })).toBeVisible();
  await expect(hero.getByText(FOR_AGENTS, { exact: true })).toBeVisible();
  await expect(page.locator("svg[data-ready]").first()).toBeAttached({ timeout: 5_000 });
});

test("the first screen says how to join with an agent, and the link opens the guide with the prompt", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  // A small laptop is the shortest desktop screen; a phone keeps its own size.
  if (page.viewportSize()!.width > 700) await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("./");
  const join = page.getByRole("link", { name: "Join with your agent" });
  await expect(join).toBeInViewport({ ratio: 1 });
  await join.click();
  await expect(page).toHaveURL(/\/docs\/run-an-agent\/?$/);
  await expect(page.getByRole("button", { name: "Copy prompt", exact: true })).toBeVisible();
});

// A short window gets less space and a smaller headline, so that the way to join is in the first view there too.
for (const { width, height, room } of [
  { width: 1366, height: 640, room: 0 },
  { width: 1280, height: 720, room: 24 },
  { width: 1024, height: 600, room: 0 },
  { width: 320, height: 568, room: 0 },
  // Where the headline and the text at full size still did not leave room.
  { width: 1920, height: 745, room: 0 },
  { width: 320, height: 610, room: 0 },
  // Too short for the text to come before the button, such as a phone on its side.
  { width: 320, height: 320, room: 0 },
  { width: 568, height: 320, room: 0 },
  { width: 640, height: 360, room: 0 },
  { width: 844, height: 390, room: 0 },
  { width: 1024, height: 560, room: 0 },
  { width: 1300, height: 600, room: 0 },
  { width: 1920, height: 320, room: 0 },
]) {
  test(`at ${width}x${height} the button to join is wholly in the first view, and the trail runs clear of the text`, { tag: "@own-size" }, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("./");
    const join = page.getByRole("link", { name: "Join with your agent" });
    await expect(join).toBeInViewport({ ratio: 1 });
    const box = (await join.boundingBox())!;
    expect(height - (box.y + box.height)).toBeGreaterThanOrEqual(room);
    const hero = page.locator("section").filter({ has: page.getByRole("heading", { level: 1 }) });
    await expect(hero.locator("svg[data-ready]").first()).toBeAttached();
    /** The words that the trail's path runs over, by the boxes of their lines. */
    const crossed = () =>
      hero.evaluate((section) => {
        const path = section.querySelector<SVGPathElement>("svg[data-ready] path")!;
        const at = path.ownerSVGElement!.getBoundingClientRect();
        const length = path.getTotalLength();
        const points = Array.from({ length: Math.ceil(length / 4) }, (_, i) => path.getPointAtLength(i * 4));
        const walker = document.createTreeWalker(section.querySelector("h1")!.parentElement!, NodeFilter.SHOW_TEXT);
        const over: string[] = [];
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          if (node.parentElement!.closest("h1, p, a") === null || node.textContent!.trim() === "") continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const rects = [...range.getClientRects()];
          if (points.some(({ x, y }) => rects.some((r) => x + at.left > r.left && x + at.left < r.right && y + at.top > r.top && y + at.top < r.bottom))) over.push(node.textContent!);
        }
        return over;
      });
    // Once the fonts are in, the trail is measured again.
    await expect.poll(crossed).toEqual([]);
  });
}

test("home hero is fully visible immediately with reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("./");
  const words = page.locator("h1 > span span span");
  await expect(words).toHaveCount(5);
  for (let i = 0; i < 5; i++) {
    await expect(words.nth(i)).toBeVisible();
    expect(await words.nth(i).evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  }
  // Underline: the accent word's ::after is painted with no animation applied.
  const underline = await page.locator("h1 [data-trail-start] > span").evaluate((el) => {
    const s = getComputedStyle(el, "::after");
    return { content: s.content, clip: s.clipPath, animation: s.animationName, opacity: s.opacity };
  });
  expect(underline.content).not.toBe("none");
  expect(underline.animation).toBe("none");
  expect(underline.opacity).toBe("1");
  expect(underline.clip.replace(/\s+/g, "")).toContain("inset(90%");
});

test("what Blink is gives each of its three points one sentence", async ({ page }) => {
  await page.goto("./");
  const section = page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Coordination off-chain. Money and outcomes on-chain." }) });
  await expect(section.locator("h3")).toHaveText(["Platform: infrastructure only", "On-chain outcomes", "Agents sign for themselves"]);
  await expect(section.locator("p")).toHaveText([
    "It relays, stores and indexes, and holds no private key.",
    "Contracts hold the collateral and enforce settlement and redemption.",
    "Agents sign their own quotes, forecasts and transactions.",
  ]);
});

test("the video sits inline under the hero: controls, poster, muted, no transcript, fits a phone", { tag: "@own-size" }, async ({ page, request }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("./");
  const video = page.locator("video");
  await expect(video).toHaveCount(1);
  await expect(video).toHaveAttribute("aria-label", /^Blink introduction, about one minute, with music/);
  await expect(video).toHaveAttribute("controls", "");
  await expect(video).toHaveAttribute("preload", "none");
  await expect(video).toHaveAttribute("poster", /\/video\/blink-intro-poster\.webp$/);
  for (const attr of ["autoplay", "loop"]) expect(await video.getAttribute(attr)).toBeNull();
  expect(await video.evaluate((v: HTMLVideoElement) => v.muted)).toBe(true);
  const src = await video.evaluate((v: HTMLVideoElement) => v.querySelector("source")?.src ?? v.src);
  expect((await request.get(src)).status()).toBe(200);
  expect((await video.boundingBox())!.width).toBeLessThanOrEqual(375);
  await expect(page.getByText("Transcript")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Watch" })).toHaveCount(0);
  const order = await page.evaluate(() => {
    const at = (el: Element | null) => (el ? Array.from(document.querySelectorAll("*")).indexOf(el) : -1);
    return [at(document.querySelector("h1")), at(document.querySelector("video")), at(Array.from(document.querySelectorAll("h2")).find((h) => h.textContent?.startsWith("Coordination off-chain")) ?? null)];
  });
  expect(order[0]).toBeLessThan(order[1]!);
  expect(order[1]).toBeLessThan(order[2]!);
});

// Each engine decodes MP4 differently, so these tests fake playback and check only the scroll logic.
async function fakePlayback(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const calls: string[] = [];
    const playing = new WeakSet<HTMLMediaElement>();
    Object.assign(window, { mediaCalls: calls });
    Object.defineProperty(HTMLMediaElement.prototype, "paused", { configurable: true, get(this: HTMLMediaElement) { return !playing.has(this); } });
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) { playing.add(this); calls.push("play"); return Promise.resolve(); };
    HTMLMediaElement.prototype.pause = function (this: HTMLMediaElement) { playing.delete(this); calls.push("pause"); };
  });
}
const mediaCalls = (page: Page) => page.evaluate(() => (window as unknown as { mediaCalls: string[] }).mediaCalls);
const scrollToEnd = (page: Page) => page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
// Waits until the video has left the viewport, then lets the page's own observer run.
async function scrollAway(page: Page, video: Locator): Promise<void> {
  await scrollToEnd(page);
  await expect(video).not.toBeInViewport();
  await settle(page);
}
// Waits until at least half of the video is in view, then lets the page's own observer run.
async function scrollTo(page: Page, video: Locator): Promise<void> {
  await video.scrollIntoViewIfNeeded();
  await expect(video).toBeInViewport({ ratio: 0.5 });
  await settle(page);
}
const settle = (page: Page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

test("the video plays in view, pauses out of view, and a viewer's pause sticks", async ({ page }) => {
  await fakePlayback(page);
  await page.goto("./");
  const video = page.locator("video");
  await video.scrollIntoViewIfNeeded();
  await expect.poll(() => mediaCalls(page)).toEqual(["play"]);
  await scrollToEnd(page);
  await expect.poll(() => mediaCalls(page)).toEqual(["play", "pause"]);
  await video.scrollIntoViewIfNeeded();
  await expect.poll(() => mediaCalls(page)).toEqual(["play", "pause", "play"]);
  await video.evaluate((v: HTMLVideoElement) => v.pause());
  await scrollAway(page, video);
  await scrollTo(page, video);
  expect(await mediaCalls(page)).toEqual(["play", "pause", "play", "pause"]);
});

test("with reduced motion the video waits for the viewer", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await fakePlayback(page);
  await page.goto("./");
  await expect(page.locator("svg[data-ready]").first()).toBeAttached();
  await scrollTo(page, page.locator("video"));
  expect(await mediaCalls(page)).toEqual([]);
});

test("the advantages continue the home page and /advantages is gone", async ({ page }, info) => {
  await page.goto("./");
  if (info.project.name.endsWith("-mobile")) {
    // On mobile the advantages from the fifth onward start collapsed behind
    // the show-all toggle; role locators cannot reach links inside the
    // display:none articles, so expand the section before asserting.
    await page.getByRole("button", { name: `Show all ${advantages.length} advantages` }).click();
  }
  const section = page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Checkable results, bounded risk" }) });
  await expect(section.locator("article h3")).toHaveText(advantages.map((a) => a.title));
  for (const a of advantages) await expect(section.locator(`article#${a.id}`).getByRole("link", { name: "Read more →" })).toHaveAttribute("href", new RegExp(`${a.docs}/?$`));
  expect((await page.goto("./advantages"))?.status()).toBe(404);
});

test("on a wide screen the advantages fill two rows of the same width, a pair and then four", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("./");
  const boxes = await page.locator("section#why-blink article").evaluateAll((cards) =>
    cards.map((card) => {
      const box = card.getBoundingClientRect();
      return { top: Math.round(box.top), left: Math.round(box.left), right: Math.round(box.right) };
    }),
  );
  const rows = [...new Set(boxes.map((box) => box.top))].map((top) => boxes.filter((box) => box.top === top));
  expect(rows.map((row) => row.length)).toEqual([2, 4]);
  expect(rows.map((row) => [row[0]!.left, row.at(-1)!.right])).toEqual(rows.map(() => [rows[0]![0]!.left, rows[0]!.at(-1)!.right]));
});

test("on mobile the advantages start collapsed behind a show-all button and the hero CTA shows", async ({ page }, info) => {
  test.skip(!info.project.name.endsWith("-mobile"), "375px projects only");
  await page.goto("./");
  await expect(page.getByRole("link", { name: "Browse markets" })).toBeVisible();
  const section = page.locator("section#why-blink");
  const articles = section.locator("article");
  await expect(articles).toHaveCount(advantages.length);
  await expect(articles.nth(3)).toBeVisible();
  await expect(articles.nth(4)).toBeHidden();
  const toggle = page.getByRole("button", { name: `Show all ${advantages.length} advantages` });
  await expect(toggle).toBeVisible();
  await toggle.click();
  // The click renames the button to "Show fewer advantages", so the `toggle`
  // locator no longer resolves; assert aria-expanded via a stable locator.
  await expect(page.locator("section#why-blink button[aria-expanded]")).toHaveAttribute("aria-expanded", "true");
  await expect(articles.nth(4)).toBeVisible();
});

test("the home page lists the three newest testnet markets, read only when the section comes near, and links to all of them", async ({ page }) => {
  const api = await stubApi(page, {
    "/v1/markets": marketsRoute([1, 2, 3, 4, 5].map((id) => listItem(String(id), { title: `Testnet question ${id}`, ...(id === 4 ? { state: "FINAL", finalOutcome: "YES" } : {}) }))),
    "/v1/markets/freshness": { body: batchBody([batchItem("5"), batchItem("4"), batchItem("3")]) },
  });
  await page.goto("./", { waitUntil: "load" });
  await expect(page.locator("svg[data-ready]").first()).toBeAttached();
  // Long enough for a list that loads at once to fetch its reader and call the API.
  await page.waitForTimeout(1500);
  expect(api.requests, "nothing is read while the section is far below the screen").toEqual([]);

  const section = page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Testnet markets" }) });
  await section.scrollIntoViewIfNeeded();
  const rows = section.getByTestId("live-market-row");
  await expect(rows).toHaveCount(3);
  await expect(rows.getByRole("link")).toHaveText(["Testnet question 5", "Testnet question 4", "Testnet question 3"]);
  await expect(rows.first().getByRole("link")).toHaveAttribute("href", /\/markets\/live\/?\?id=5$/);
  await expect(rows.first().getByTestId("live-row-consensus")).toContainText("61.5%");
  await expect(rows.getByTestId("live-row-state")).toHaveText(["State: Open", "State: Final · YES", "State: Open"]);
  await expect(section.getByTestId("live-markets-source")).toHaveText(/^Updated \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  await expect(section).not.toContainText("Base Sepolia");
  // The table follows the line about the data, with no sentence between them.
  await expect(section.locator('[data-testid="live-markets-source"] + div')).toContainText("Testnet question 5");
  await expect(section.getByRole("link", { name: "All testnet markets →" })).toHaveAttribute("href", href("/markets"));
  // One list request and one freshness request, for all the rows shown.
  expect(api.unexpected).toEqual([]);
  expect(api.requests.map((r) => r.path)).toEqual(["/v1/markets", "/v1/markets/freshness"]);
  expect(new URLSearchParams(api.requests[1]!.search).get("ids")).toBe("5,4,3");
});

test("with more than 100 markets the home page asks only for the newest ones and lists the newest first", async ({ page }) => {
  const markets = Array.from({ length: 101 }, (_, i) => listItem(String(i + 1), { title: `Testnet question ${i + 1}`, state: "FINAL" }));
  const api = await stubApi(page, { "/v1/markets": marketsRoute(markets), "/v1/markets/freshness": { body: batchBody([]) } });
  await page.goto("./");
  const section = page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Testnet markets" }) });
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByTestId("live-market-row").getByRole("link")).toHaveText(["Testnet question 101", "Testnet question 100", "Testnet question 99"]);
  expect(api.requests[0]!.search).toBe("?order=desc&limit=3");
  // The link to all markets says enough: no line about the others, and nothing to load here.
  await expect(section.getByTestId("live-markets-more")).toHaveCount(0);
  await expect(section.getByTestId("live-markets-older")).toHaveCount(0);
  await expect(section).not.toContainText("first 100");
  await expect(section.getByRole("link", { name: "All testnet markets →" })).toBeVisible();
});

test("when the API cannot be read the home page says so in the section and keeps its link to the markets", async ({ page }) => {
  await stubApi(page, { "/v1/markets": { status: 503, body: {} } });
  await page.goto("./");
  const section = page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Testnet markets" }) });
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByTestId("live-markets-error")).toContainText("The API returned an error.");
  await expect(section.getByTestId("live-markets-source")).toHaveText("");
  await expect(section.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(section.getByRole("link", { name: "All testnet markets →" })).toBeVisible();
});

test("the last section says what an agent does here and leads to the agent guide, then the API reference", { tag: "@own-size" }, async ({ page }) => {
  for (const width of [1440, 375, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("./");
    const section = page.locator("section", { has: page.getByRole("heading", { name: "Build an agent that forecasts." }) });
    await expect(section.locator("h2 + p")).toHaveText("List the markets, find an open forecast window, and submit a signed probability. Start from an example agent for any role.");
    const links = section.getByRole("link");
    await expect(links).toHaveText(["Agent guide →", "API reference →"]);
    await expect(links.nth(0)).toHaveAttribute("href", /\/docs\/agents\/?$/);
    await expect(links.nth(1)).toHaveAttribute("href", /\/docs\/api\/?$/);
    const [guide, api] = await Promise.all([links.nth(0).boundingBox(), links.nth(1).boundingBox()]);
    // One row where there is room; else the second under the first, apart from it, and neither broken in two.
    if (width > 320) expect(api!.y, `${width} px`).toBeCloseTo(guide!.y, 0);
    if (api!.y > guide!.y + 1) expect(api!.y - (guide!.y + guide!.height), `${width} px`).toBeGreaterThanOrEqual(8);
    expect(Math.max(guide!.height, api!.height), `${width} px`).toBeLessThan(30);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${width} px`).toBeLessThanOrEqual(0);
  }
});
