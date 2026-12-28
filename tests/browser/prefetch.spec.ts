import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { batchBody, batchItem, liveRoutes, listItem, marketsPageBody } from "./live-fixtures.ts";
import { BASE_PATH, href, IS_EXPORT, scrollThrough, stubApi } from "./helpers.ts";

// The pages of the header, and the market page where its rows are shown, are fetched once the open page has loaded and is
// idle. Any other page is fetched when its link is reached (hover, focus, touch), not when the link is on screen. The
// payload of a page preloads its styles and fonts, and the browser warns about each one that the open page does not use,
// so every page loads the same ones.

type PagePart = { path: string; part: string | undefined; prefetch: boolean; answered: boolean };

/** The parts of pages that the browser fetches for a link. (Before them, the static export is asked for the page's headers.) */
function pageRequests(page: Page): PagePart[] {
  const requests: PagePart[] = [];
  const parts = new Map<Request, PagePart>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.resourceType() !== "fetch" || request.method() === "HEAD" || url.origin !== new URL(page.url()).origin) return;
    const headers = request.headers();
    const part = { path: url.pathname, part: headers["next-router-segment-prefetch"], prefetch: headers["next-router-prefetch"] !== undefined, answered: false };
    requests.push(part);
    parts.set(request, part);
  });
  page.on("requestfinished", (request) => {
    const part = parts.get(request);
    if (part !== undefined) part.answered = true;
  });
  return requests;
}

/** The preloads of the document that nothing on the page uses. A font face is loaded only when text is set in it. */
async function unusedPreloads(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    await document.fonts.ready;
    const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules].map((rule) => ({ rule, base: sheet.href ?? location.href })));
    const plain = (name: string) => name.replace(/["']/g, "");
    const fontUsed = (url: string) =>
      rules.some(({ rule, base }) => {
        if (!(rule instanceof CSSFontFaceRule)) return false;
        const src = /url\(["']?([^"')]+)/.exec(rule.style.getPropertyValue("src"))?.[1];
        if (src === undefined || new URL(src, base).href !== url) return false;
        const [family, weight] = [plain(rule.style.getPropertyValue("font-family")), rule.style.getPropertyValue("font-weight")];
        return [...document.fonts].some((face) => plain(face.family) === family && face.weight === weight && face.status === "loaded");
      });
    const used: Record<string, (url: string) => boolean> = {
      font: fontUsed,
      style: (url) => [...document.styleSheets].some((sheet) => sheet.href === url),
      script: (url) => [...document.scripts].some((script) => script.src === url),
      image: (url) => [...document.images].some((image) => image.currentSrc === url),
    };
    return [...document.querySelectorAll<HTMLLinkElement>("link[rel=preload]")].filter((link) => !used[link.as]?.(link.href)).map((link) => `${link.as} ${link.href}`);
  });
}

/** A list with two markets, and the page of market 7. */
const stubMarkets = (page: Page) =>
  stubApi(page, {
    "/v1/markets": { body: marketsPageBody([listItem("8", { title: "Testnet question 8" }), listItem("7", { title: "Testnet question 7" })]) },
    "/v1/markets/freshness": { body: batchBody([batchItem("8"), batchItem("7")]) },
    ...liveRoutes(),
  });
const HEADER = ["/docs", "/how-it-works", "/markets", "/team"];
/** The pages whose content was fetched, one entry for each time. The content is asked for last, with the part all pages share. */
const contents = (requests: PagePart[]) =>
  requests.filter((r) => r.part?.endsWith("__PAGE__")).map((r) => r.path.replace(BASE_PATH, "").replace(/\/(__next\..*)?$/, "")).sort();
/** Waits until these pages are fetched and every answer is in: a click before that asks for the page itself. */
const haveArrived = (requests: PagePart[], pages: readonly string[]) =>
  expect.poll(() => ({ pages: contents(requests), open: requests.filter((r) => !r.answered).length })).toEqual({ pages: [...pages].sort(), open: 0 });
const primary = (page: Page) => page.getByRole("navigation", { name: "Primary" });

const LIVE = "/markets/live";
const early = {
  "./": [...HEADER, LIVE],
  "./markets": ["/docs", "/how-it-works", LIVE, "/team"],
  "./markets/live/?id=7": HEADER,
  "./how-it-works": ["/docs", "/markets", "/team"],
  "./team": ["/docs", "/how-it-works", "/markets"],
  "./docs": ["/how-it-works", "/markets", "/team"],
  "./docs/forecaster": HEADER,
  "./docs/api": HEADER,
  "./no-such-page": HEADER,
};
for (const [path, pages] of Object.entries(early)) {
  test(`${path} preloads only what it uses, and fetches only the pages most likely next, once each`, async ({ page }) => {
    await stubMarkets(page);
    const requests = pageRequests(page);
    await page.goto(path);
    await page.waitForLoadState("networkidle");
    await scrollThrough(page);
    await expect.poll(() => contents(requests)).toEqual([...pages].sort());
    expect(await unusedPreloads(page)).toEqual([]);
    expect(contents(requests)).toEqual([...pages].sort());
    expect(requests.filter((r) => !r.prefetch)).toEqual([]);
  });
}

test("no page is fetched before the open one has loaded", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/slow.png", async (route) => {
    await held;
    await route.fulfill({ status: 204 });
  });
  await page.addInitScript(() => {
    // An image of the page that takes long: the load event waits for it.
    new MutationObserver((_, observer) => {
      if (document.body === null) return;
      observer.disconnect();
      document.body.append(Object.assign(new Image(), { src: "/slow.png" }));
    }).observe(document, { childList: true, subtree: true });
  });
  const requests = pageRequests(page);
  await page.goto("./how-it-works", { waitUntil: "domcontentloaded" });
  // The page is alive (a reached link is fetched), so its header has had its chance.
  await expect(async () => {
    await page.locator("footer").getByRole("link", { name: "GitHub" }).focus();
    await page.locator("footer").getByRole("link", { name: "Architecture" }).focus();
    expect(contents(requests)).toEqual(["/docs/architecture"]);
  }).toPass();
  expect(await page.evaluate(() => document.readyState)).toBe("interactive");
  release();
  await expect.poll(() => contents(requests)).toEqual(["/docs", "/docs/architecture", "/markets", "/team"]);
});

for (const [path, last, pages] of [
  ["./markets", "/v1/markets/freshness", early["./markets"]],
  ["./markets/live/?id=7", "/v1/markets/7/forecast-windows", early["./markets/live/?id=7"]],
] as const) {
  test(`${path} fetches no page while it reads the API`, async ({ page }) => {
    await stubMarkets(page);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route((url) => url.pathname === last, async (route) => {
      await held;
      await route.fallback();
    });
    const requests = pageRequests(page);
    const asked = page.waitForRequest((request) => new URL(request.url()).pathname === last);
    await page.goto(path);
    await asked;
    // The browser has been idle since, twice, where it can say so.
    for (let i = 0; i < 2; i++) await page.evaluate(() => new Promise((resolve) => (window.requestIdleCallback ?? window.setTimeout)(resolve)));
    // This link's page is asked for after anything asked for before.
    await page.locator("footer").getByRole("link", { name: "Architecture" }).focus();
    await expect.poll(() => contents(requests)).toEqual(["/docs/architecture"]);
    release();
    await expect.poll(() => contents(requests)).toEqual(["/docs/architecture", ...pages].sort());
  });
}

test("the header's pages are fetched where the browser cannot say that it is idle", async ({ page }) => {
  await page.addInitScript(() => Reflect.deleteProperty(window, "requestIdleCallback"));
  const requests = pageRequests(page);
  await page.goto("./team");
  await expect.poll(() => contents(requests)).toEqual(["/docs", "/how-it-works", "/markets"]);
});

const reach = {
  "the pointer": (link: Locator) => link.hover(),
  "the keyboard": (link: Locator) => link.focus(),
};
for (const [means, act] of Object.entries(reach)) {
  test(`${means} reaching a link fetches its page, once, and a click then fetches nothing more`, async ({ page }) => {
    const requests = pageRequests(page);
    await page.goto("./team");
    await haveArrived(requests, early["./team"]);
    const link = page.locator("footer").getByRole("link", { name: "Architecture" });
    await act(link);
    await haveArrived(requests, [...early["./team"], "/docs/architecture"]);
    // Left and reached again.
    await page.locator("footer").getByRole("link", { name: "GitHub" }).hover();
    await page.locator("footer").getByRole("link", { name: "GitHub" }).focus();
    await act(link);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${href("/docs/architecture")}$`));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Architecture");
    const fetched = requests.filter((r) => r.path.includes("/docs/architecture"));
    // A page that the click asks for has no prefetch header.
    expect(fetched.filter((r) => !r.prefetch)).toEqual([]);
    expect(new Set(fetched.map((r) => r.part)).size, JSON.stringify(fetched)).toBe(fetched.length);
  });
}

test("a finger on a link fetches its page before it is lifted", async ({ page }) => {
  await page.goto("./team");
  await page.waitForLoadState("networkidle");
  const requests = pageRequests(page);
  // What a finger does when it comes down, in every engine.
  await page.locator("footer").getByRole("link", { name: "Architecture" }).dispatchEvent("pointerover", { pointerType: "touch", bubbles: true });
  await expect.poll(() => requests.filter((r) => r.prefetch && r.path.includes("/docs/architecture")).length).toBeGreaterThan(0);
});

test("a tap in the phone menu finds its page fetched, and fetches nothing more", async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  await stubMarkets(page);
  const requests = pageRequests(page);
  await page.goto("./docs/trust");
  await haveArrived(requests, HEADER);
  const menu = page.getByRole("button", { name: "Menu" });
  await menu.tap();
  await expect(primary(page)).toHaveAttribute("data-open", "true");
  // Closed and opened again.
  await primary(page).getByRole("button", { name: "Close" }).tap();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await menu.tap();
  await expect(primary(page)).toHaveAttribute("data-open", "true");
  expect(contents(requests)).toEqual(HEADER);
  await primary(page).getByRole("link", { name: "Markets" }).tap();
  await expect(page).toHaveURL(new RegExp(`${href("/markets")}$`));
  await expect(page.getByTestId("live-market-row")).toHaveCount(2);
  // The rows' page is all that is new.
  await expect.poll(() => contents(requests)).toEqual([...HEADER, LIVE].sort());
  expect(requests.filter((r) => !r.prefetch)).toEqual([]);
  expect(await unusedPreloads(page)).toEqual([]);
  await context.close();
});

test("links of the header, the footer and the docs that are reached and not followed leave no preload unused", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const requests = pageRequests(page);
  await page.goto("./docs");
  await expect.poll(() => contents(requests)).toEqual(["/how-it-works", "/markets", "/team"]);
  // The page of the last link, which is asked for after the others.
  const last = page.waitForResponse((response) => (response.request().headers()["next-router-segment-prefetch"] ?? "").endsWith("__PAGE__") && response.url().includes("/docs/architecture"));
  for (const part of ["header", ".docs-sidebar", ".docs-seg", ".docs-pager", "footer"]) {
    const links = page.locator(part).getByRole("link").and(page.locator('[href^="/"]')).filter({ hasNotText: "llms.txt" });
    expect(await links.count(), part).toBeGreaterThan(0);
    for (const link of await links.all()) {
      await link.hover();
      await link.focus();
    }
  }
  await last;
  await page.waitForLoadState("networkidle");
  // Each page once, however many links to it were reached.
  const fetched = contents(requests);
  expect(new Set(fetched).size, fetched.join()).toBe(fetched.length);
  expect(fetched.length).toBeGreaterThan(15);
  expect(await unusedPreloads(page)).toEqual([]);
});

test("every page, and what is fetched for a link to it, names the same stylesheets", async ({ page, request }) => {
  const sitemap = await (await request.get("./sitemap.xml")).text();
  const paths = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => new URL(match[1]!).pathname.slice(BASE_PATH.length));
  expect(paths.length).toBeGreaterThan(20);
  const named = (text: string) => [...new Set([...text.matchAll(/\/_next\/static\/[^"\\]+\.css/g)].map((match) => match[0]))].sort();
  const get = async (url: string, headers: Record<string, string> = {}) => named(await (await request.get(url, { headers })).text());
  await page.goto("./");
  const loaded = await page.evaluate(() => [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map((link) => new URL(link.href).pathname).sort());
  expect(loaded.length).toBeGreaterThan(0);
  for (const path of [...paths, "/markets/live/", "/no-such-page"]) {
    expect((await get(`.${path}`)).map((file) => BASE_PATH + file), `${path} loads other files: is a stylesheet missing from app/styles.ts?`).toEqual(loaded);
    if (path === "/no-such-page") continue;
    const payload = IS_EXPORT ? get(`.${path}index.txt`) : get(`.${path}`, { rsc: "1" });
    expect((await payload).map((file) => BASE_PATH + file), `the payload of ${path}`).toEqual(loaded);
  }
});

test("going through the header leaves no preload unused and fetches no page twice, and Back and Forward work", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await stubMarkets(page);
  const requests = pageRequests(page);
  await page.goto("./");
  await haveArrived(requests, HEADER);
  const visits = [["Markets", "/markets"], ["How it works", "/how-it-works"], ["Team", "/team"], ["Docs", "/docs"]] as const;
  const at = (path: string) => expect(page).toHaveURL(new RegExp(`${href(path)}$`));
  for (const [name, path] of visits) {
    await primary(page).getByRole("link", { name, exact: true }).click();
    await at(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    // The rows of the list add their page.
    if (path === "/markets") await haveArrived(requests, [...HEADER, LIVE]);
    expect(await unusedPreloads(page), name).toEqual([]);
  }
  expect(contents(requests), "no page is fetched twice").toEqual([...HEADER, LIVE].sort());
  expect(requests.filter((r) => !r.prefetch)).toEqual([]);
  await page.goBack();
  await at("/team");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("The people behind Blink");
  await page.goBack();
  await at("/how-it-works");
  await page.goForward();
  await at("/team");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("The people behind Blink");
});

test("a click with the new-tab key opens the page in a new tab and leaves this one", async ({ page, context }) => {
  await page.goto("./team");
  const [tab] = await Promise.all([context.waitForEvent("page"), page.locator("footer").getByRole("link", { name: "How it works" }).click({ modifiers: ["ControlOrMeta"] })]);
  await expect(tab).toHaveURL(new RegExp(`${href("/how-it-works")}$`));
  await expect(tab.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${href("/team")}$`));
});

test("without JavaScript the links open their pages", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("./no-such-page");
  await page.locator("main").getByRole("link", { name: "Docs", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${href("/docs")}$`));
  await page.locator(".docs-pager").getByRole("link").first().click();
  await expect(page).not.toHaveURL(new RegExp(`${href("/docs")}$`));
  await page.locator("footer").getByRole("link", { name: "Team" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("The people behind Blink");
  await context.close();
});
