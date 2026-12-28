import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { batchBody, batchItem, liveRoutes, listItem, marketsPageBody } from "./live-fixtures.ts";
import { BASE_PATH, href, IS_EXPORT, stubApi } from "./helpers.ts";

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
const HEADER = ["/docs", "/dashboard", "/how-it-works", "/markets", "/team"];
/** The pages whose content was fetched, one entry for each time. The content is asked for last, with the part all pages share. */
const contents = (requests: PagePart[]) =>
  requests.filter((r) => r.part?.endsWith("__PAGE__")).map((r) => r.path.replace(BASE_PATH, "").replace(/\/(__next\..*)?$/, "")).sort();
/** The parts of pages that were fetched more than once: a page's tree is one, asked for before its content. */
const repeated = (requests: PagePart[]) => {
  const parts = requests.map((r) => `${r.path} ${r.part}`);
  return parts.filter((part, i) => parts.indexOf(part) !== i);
};
/** Waits until these pages are fetched and every answer is in: a click before that asks for the page itself. */
const haveArrived = (requests: PagePart[], pages: readonly string[]) =>
  expect.poll(() => ({ pages: contents(requests), open: requests.filter((r) => !r.answered).length }), { intervals: [50] }).toEqual({ pages: [...pages].sort(), open: 0 });
const primary = (page: Page) => page.getByRole("navigation", { name: "Primary" });

const LIVE = "/markets/live";

/** Brings every part of the page on screen, one screen at a time. */
const showAll = (page: Page) =>
  page.evaluate(async () => {
    for (let top = 0; ; top += window.innerHeight) {
      window.scrollTo({ top, behavior: "instant" });
      // An observer made now is told after all that were there before it, those of the links included.
      await new Promise<void>((told) => {
        const observer = new IntersectionObserver(() => (observer.disconnect(), told()));
        observer.observe(document.body);
      });
      if (top + window.innerHeight >= document.documentElement.scrollHeight) return;
    }
  });

/**
 * Reaches a link that nothing else fetches: its page is asked for after anything that was asked for before. The page
 * stays where it is, because a browser may tell a link that scrolls under the last tap that it was reached.
 */
const reachLast = (page: Page, name: "Architecture" | "Roles") =>
  page.locator("footer").getByRole("link", { name, exact: true }).evaluate((link) => link.focus({ preventScroll: true }));

/** What is fetched when the page is idle, the last answer of the API it waits for, and what is fetched once it was read to its end. */
type Visit = { path: string; idle: string[]; api?: string; read?: string[] };
const visits: Record<string, Visit[]> = {
  "the pages of the markets": [
    { path: "./markets", idle: ["/docs", "/dashboard", "/how-it-works", LIVE, "/team"], api: "/v1/markets/freshness" },
    { path: "./markets/live/?id=7", idle: HEADER, api: "/v1/markets/7/forecast-windows" },
  ],
  "the other pages": [
    { path: "./", idle: HEADER, read: [LIVE] },
    { path: "./how-it-works", idle: ["/dashboard", "/docs", "/markets", "/team"] },
    { path: "./dashboard", idle: ["/docs", "/how-it-works", "/markets", "/team"] },
    { path: "./team", idle: ["/docs", "/dashboard", "/how-it-works", "/markets"] },
    { path: "./docs", idle: ["/dashboard", "/how-it-works", "/markets", "/team"] },
    // This one has a sketch, the others of the docs mostly not.
    { path: "./docs/forecaster", idle: HEADER },
    { path: "./no-such-page", idle: HEADER },
  ],
};
for (const [group, pages] of Object.entries(visits)) {
  test(`${group} preload only what they use, and fetch only the pages most likely next, once each`, async ({ page }) => {
    await stubMarkets(page);
    const requests = pageRequests(page);
    for (const { path, idle, api, read = [] } of pages) {
      await test.step(path, async () => {
        requests.length = 0;
        const before: string[] = [];
        if (api === undefined) await page.goto(path);
        else {
          let release = () => {};
          const held = new Promise<void>((resolve) => (release = resolve));
          await page.route((url) => url.pathname === api, async (route) => {
            await held;
            await route.fallback();
          });
          const asked = page.waitForRequest((request) => new URL(request.url()).pathname === api);
          await page.goto(path);
          await asked;
          // The browser has been idle since, twice, where it can say so.
          for (let i = 0; i < 2; i++) await page.evaluate(() => new Promise((resolve) => (window.requestIdleCallback ?? window.setTimeout)(resolve)));
          await reachLast(page, "Roles");
          before.push("/docs/roles");
          await haveArrived(requests, before);
          release();
        }
        await haveArrived(requests, [...before, ...idle]);
        await showAll(page);
        await haveArrived(requests, [...before, ...idle, ...read]);
        await reachLast(page, "Architecture");
        await haveArrived(requests, [...before, ...idle, ...read, "/docs/architecture"]);
        expect(requests.filter((r) => !r.prefetch)).toEqual([]);
        expect(await unusedPreloads(page)).toEqual([]);
      });
    }
  });
}

// The content of the market page starts later than the header, by up to a second on a busy machine. The moment that the
// header waits for is made to come first here: it was then taken for idle, and the pages were fetched before the data.
for (const [name, path, api] of [["a market", "./markets/live/?id=7", "/v1/markets/7/forecast-windows"], ["no market", "./markets/live/", undefined]] as const) {
  test(`the page of ${name} fetches no other page before its content has started, and then the header's`, async ({ page }) => {
    await page.addInitScript(() => {
      Reflect.deleteProperty(window, "requestIdleCallback");
      Reflect.deleteProperty(Window.prototype, "requestIdleCallback");
      // The wait begins as soon as the header starts, not at the load event, which on a busy machine can come after the content.
      Object.defineProperty(document, "readyState", { configurable: true, get: () => "complete" });
      const later = window.setTimeout.bind(window);
      // The first wait of whenIdle ends at once, and says whether the content had started.
      let first = true;
      window.setTimeout = ((task: () => void, ms?: number) => {
        if (ms !== 200 || !first) return later(task, ms);
        first = false;
        document.documentElement.dataset["early"] = String(document.querySelector("[role=status]")?.textContent?.includes("needs JavaScript") === true);
        task();
        return 0;
      }) as typeof window.setTimeout;
    });
    await stubMarkets(page);
    const requests = pageRequests(page);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    if (api !== undefined) {
      await page.route((url) => url.pathname === api, async (route) => {
        await held;
        await route.fallback();
      });
    }
    const asked = api === undefined ? undefined : page.waitForRequest((request) => new URL(request.url()).pathname === api);
    await page.goto(path);
    await asked;
    await expect(page.locator("html")).toHaveAttribute("data-early", "true");
    const before: string[] = [];
    if (api !== undefined) {
      await reachLast(page, "Roles");
      before.push("/docs/roles");
      await haveArrived(requests, before);
      release();
    }
    await haveArrived(requests, [...before, ...HEADER]);
  });
}

test("before the open page has loaded only a reached link fetches, and the rows of the list share one fetch", async ({ page }) => {
  await stubMarkets(page);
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
  await page.goto("./markets", { waitUntil: "domcontentloaded" });
  // Drawn by the scripts, so the header has had its chance too.
  const rows = page.getByTestId("live-market-row").getByRole("link");
  await expect(rows).toHaveCount(2);
  await reachLast(page, "Architecture");
  await haveArrived(requests, ["/docs/architecture"]);
  for (const row of await rows.all()) await row.focus();
  await reachLast(page, "Roles");
  await haveArrived(requests, ["/docs/architecture", LIVE, "/docs/roles"]);
  expect(repeated(requests)).toEqual([]);
  expect(await page.evaluate(() => document.readyState)).toBe("interactive");
  release();
  await haveArrived(requests, ["/docs/architecture", LIVE, "/docs/roles", "/docs", "/dashboard", "/how-it-works", "/team"]);
});

test("the pointer, the keyboard and a finger fetch the page of a link they reach, once, and a click then fetches nothing more", async ({ page }) => {
  const requests = pageRequests(page);
  await page.goto("./team");
  const fetched = ["/docs", "/dashboard", "/how-it-works", "/markets"];
  await haveArrived(requests, fetched);
  const footer = page.locator("footer");
  const reach: [string, string, (link: Locator) => Promise<void>][] = [
    ["Roles", "/docs/roles", (link) => link.hover()],
    ["API reference", "/docs/api", (link) => link.focus()],
    // What a finger does when it comes down, in every engine.
    ["Agent guide", "/docs/agents", (link) => link.dispatchEvent("pointerover", { pointerType: "touch", bubbles: true })],
  ];
  for (const [name, path, act] of reach) {
    const link = footer.getByRole("link", { name, exact: true });
    await act(link);
    fetched.push(path);
    await haveArrived(requests, fetched);
    // Left and reached again.
    await footer.getByRole("link", { name: "GitHub" }).hover();
    await footer.getByRole("link", { name: "GitHub" }).focus();
    await act(link);
  }
  for (const [name, path] of reach) {
    await footer.getByRole("link", { name, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${href(path)}$`));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
    // The page that was open first is one of the header's too, and is fetched once it is left.
    await haveArrived(requests, [...fetched, "/team"]);
  }
  // A page that a click asks for has no prefetch header.
  expect(requests.filter((r) => !r.prefetch)).toEqual([]);
  expect(repeated(requests)).toEqual([]);
  expect(await unusedPreloads(page)).toEqual([]);
});

test("a tap in the phone menu finds its page fetched, and fetches nothing more", async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  const requests = pageRequests(page);
  await page.goto("./docs/trust");
  await haveArrived(requests, HEADER);
  await page.getByRole("button", { name: "Menu" }).tap();
  await primary(page).getByRole("link", { name: "Team" }).tap();
  await expect(page).toHaveURL(new RegExp(`${href("/team")}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("The people behind Blink");
  await reachLast(page, "Architecture");
  await haveArrived(requests, [...HEADER, "/docs/architecture"]);
  expect(requests.filter((r) => !r.prefetch)).toEqual([]);
  await context.close();
});

test("links of the header, the footer and the docs that are reached and not followed leave no preload unused", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const requests = pageRequests(page);
  await page.goto("./docs");
  await haveArrived(requests, ["/dashboard", "/how-it-works", "/markets", "/team"]);
  const reached = await page.evaluate(() =>
    ["header", ".docs-sidebar", ".docs-seg", ".docs-pager", "footer"].flatMap((part) => {
      const links = [...document.querySelectorAll<HTMLAnchorElement>(`${part} a[href^="/"]`)].filter((link) => link.checkVisibility() && !link.href.endsWith(".txt"));
      if (links.length === 0) throw new Error(`no link in ${part}`);
      for (const link of links) link.focus();
      return links.map((link) => link.pathname);
    }),
  );
  // Each page once, however many links to it were reached.
  const pages = [...new Set(reached.map((path) => path.slice(BASE_PATH.length).replace(/\/$/, "")))];
  expect(pages.length).toBeGreaterThan(15);
  await haveArrived(requests, pages);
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
  const check = async (path: string) => {
    expect((await get(`.${path}`)).map((file) => BASE_PATH + file), `${path} loads other files: is a stylesheet missing from app/styles.ts?`).toEqual(loaded);
    if (path === "/no-such-page") return;
    const payload = IS_EXPORT ? get(`.${path}index.txt`) : get(`.${path}`, { rsc: "1" });
    expect((await payload).map((file) => BASE_PATH + file), `the payload of ${path}`).toEqual(loaded);
  };
  await Promise.all([...paths, "/markets/live/", "/no-such-page"].map(check));
});

test("going through the header leaves no preload unused and fetches no page twice, and Back and Forward work", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await stubMarkets(page);
  const requests = pageRequests(page);
  await page.goto("./");
  await haveArrived(requests, HEADER);
  const at = async (path: string, heading: string) => {
    await expect(page).toHaveURL(new RegExp(`${href(path)}$`));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading);
  };
  const steps = [["Markets", "/markets", "Markets"], ["Dashboard", "/dashboard", "Agent dashboard"], ["How it works", "/how-it-works", "From a question to a scored forecast"], ["Team", "/team", "The people behind Blink"], ["Docs", "/docs", "Overview"]] as const;
  for (const [name, path, heading] of steps) {
    await primary(page).getByRole("link", { name, exact: true }).click();
    await at(path, heading);
    // The rows of the list add their page.
    await haveArrived(requests, [...HEADER, LIVE]);
    expect(await unusedPreloads(page), name).toEqual([]);
  }
  await reachLast(page, "Architecture");
  await haveArrived(requests, [...HEADER, LIVE, "/docs/architecture"]);
  expect(requests.filter((r) => !r.prefetch)).toEqual([]);
  await page.goBack();
  await at("/team", "The people behind Blink");
  await page.goBack();
  await at("/how-it-works", "From a question to a scored forecast");
  await page.goForward();
  await at("/team", "The people behind Blink");
});

test("a click with the new-tab key opens the page in a new tab and leaves this one", async ({ page, baseURL }) => {
  // What a server in front of the site answers, because Playwright can miss a tab that has opened (no "page" event), and
  // mostly attaches to it too late to see its document. Only a document is asked for with "text/html" first.
  const documents: string[] = [];
  const server = createServer((asked, answer) => {
    const site = httpRequest(new URL(asked.url!, baseURL), { method: asked.method, headers: asked.headers }, (got) => {
      if (asked.headers.accept?.startsWith("text/html")) documents.push(`${got.statusCode} ${asked.url}`);
      got.pipe(answer.writeHead(got.statusCode!, got.headers));
    });
    asked.pipe(site.on("error", () => answer.destroy()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}${href("/team")}`);
    const left: string[] = [];
    page.on("request", (request) => request.isNavigationRequest() && left.push(request.url()));
    await page.locator("footer").getByRole("link", { name: "How it works" }).click({ modifiers: ["ControlOrMeta"] });
    await expect.poll(() => documents).toEqual([`200 ${href("/team")}`, `200 ${href("/how-it-works")}`]);
    // It was another tab that asked: this one still shows its page, and has not begun to leave it.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("The people behind Blink");
    await expect(page).toHaveURL(new RegExp(`${href("/team")}$`));
    expect(left).toEqual([]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("without JavaScript the links open their pages", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("./no-such-page");
  await page.locator("main").getByRole("link", { name: "Docs", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${href("/docs")}$`));
  await page.locator("footer").getByRole("link", { name: "Team" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("The people behind Blink");
  await context.close();
});
