import { expect, test, type Page } from "@playwright/test";
import {
  FIRST_DEADLINE,
  FORECASTERS,
  SUMMARIES,
  agentNote,
  forecastView,
  forecastsBody,
  forecastsByWindow,
  liveRoutes,
  noteHash,
  windowIdOfDay,
} from "./live-fixtures.ts";
import { API_ORIGIN, stubApi, type StubResponse } from "./helpers.ts";

// The "Trade reasoning" block under a window's answers on a market page: what agents publish about their
// trades, in a note's `tradeTheses` or in the document a note names in `detail`. All values are made up.

const SHORT = ["0xa729…ab24", "0x1f1f…1f1f", "0x3e3e…3e3e"] as const;
const tx = (digit: string) => `0x${digit.repeat(64)}`;
const EXPLORER = "https://sepolia.basescan.org/tx/";
/** The shape the notes of the testnet's markets 29 and 30 carry. */
const TRADE = {
  makerThesis: "The latest readings sit just above the line, so I quote YES below the raw estimate.",
  makerThesis2: "The first quote filled, so I move my YES quote up.",
  takerThesis: "The readings have held for four reports, so YES is cheap at these quotes.",
  takerSide: "YES",
  executedSide: "YES",
  fills: [
    { n: 1, side: "YES", priceBps: 7800, tx: tx("1") },
    { n: 2, side: "YES", priceBps: 8100, tx: tx("2") },
  ],
};
/** A trade with one text, to tell documents apart. */
const trade = (text: string) => ({ takerThesis: text, takerSide: "NO" });
const detailHash = (n: number) => `0x${n.toString(16).repeat(64)}`;
const document = (tradeTheses: unknown): StubResponse => ({ body: { schema: "blink.trade-reasoning/0.1", tradeTheses } });

const live = "./markets/live/?id=7";
const reasoning = (page: Page) => page.locator('section[aria-labelledby="why-h"]');
const block = (page: Page) => reasoning(page).getByTestId("trade-reasoning");
const groups = (page: Page) => block(page).getByTestId("thesis-group");
const texts = (page: Page) => block(page).getByTestId("thesis-text");
const contentPaths = (requests: { path: string }[]) => requests.filter((r) => r.path.startsWith("/v1/content/")).map((r) => r.path).sort();
const paths = (...hashes: string[]) => hashes.map((h) => `/v1/content/${h}`).sort();

/** The route of the note behind answer `n` (1 to 3) of the latest window. */
const note = (n: number, extra: { tradeTheses?: unknown; detail?: string | null; day?: number }): Record<string, StubResponse> => ({
  [`/v1/content/${noteHash(n)}`]: { body: agentNote({ summary: SUMMARIES[n - 1]!, forecaster: FORECASTERS[n - 1]!, ...extra }) },
});
const notes = (of: (i: number) => { tradeTheses?: unknown; detail?: string | null }) => ({ ...note(1, of(0)), ...note(2, of(1)), ...note(3, of(2)) });

test("the trade reasoning that all three notes of a market carry is drawn once under the answers, with its fills", async ({ page }) => {
  const api = await stubApi(page, { ...liveRoutes(), ...notes(() => ({ tradeTheses: TRADE })) });
  await page.goto(live);
  await expect(block(page).getByRole("heading", { level: 4 })).toHaveText("Trade reasoning");
  await expect(block(page)).toContainText("The agents' own words. Blink checks neither them nor the fills.");
  await expect(groups(page)).toHaveCount(1);
  await expect(groups(page)).toContainText(`Published by ${SHORT.join(", ")}`);
  await expect(block(page).getByTestId("thesis-role")).toHaveText(["Maker", "Maker, quote 2", "Taker, bought YES"]);
  await expect(texts(page)).toHaveText([TRADE.makerThesis, TRADE.makerThesis2, TRADE.takerThesis]);
  const fills = block(page).getByRole("listitem");
  await expect(fills).toHaveText(["YES at 78.0% 0x1111…1111", "YES at 81.0% 0x2222…2222"]);
  const links = block(page).getByRole("link");
  await expect(links).toHaveCount(2);
  for (const [i, hash] of [tx("1"), tx("2")].entries()) {
    await expect(links.nth(i)).toHaveAttribute("href", `${EXPLORER}${hash}`);
    await expect(links.nth(i)).toHaveAttribute("rel", "noreferrer");
    // Opens as the site's other external links do: in the same tab.
    expect(await links.nth(i).getAttribute("target")).toBeNull();
  }
  // Under the answers, and the answers still show their own reasoning only.
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveText([...SUMMARIES.slice(0, 3)]);
  const answersBox = (await reasoning(page).getByTestId("reasoning-answer").last().boundingBox())!;
  expect((await block(page).boundingBox())!.y).toBeGreaterThanOrEqual(answersBox.y + answersBox.height);
  // The notes carry it, so nothing more is read.
  expect(contentPaths(api.requests)).toEqual(paths(noteHash(1), noteHash(2), noteHash(3)));
});

test("the document a note names in detail is read once for each hash and drawn once for each reasoning", async ({ page }) => {
  const api = await stubApi(page, {
    ...liveRoutes(),
    ...notes((i) => ({ detail: i === 2 ? detailHash(0xb) : detailHash(0xa) })),
    [`/v1/content/${detailHash(0xa)}`]: document(TRADE),
    [`/v1/content/${detailHash(0xb)}`]: document(trade("I took the other side.")),
  });
  await page.goto(live);
  await expect(groups(page)).toHaveCount(2);
  await expect(groups(page).nth(0)).toContainText(`Published by ${SHORT[0]}, ${SHORT[1]}`);
  await expect(groups(page).nth(1)).toContainText(`Published by ${SHORT[2]}`);
  await expect(groups(page).nth(1).getByTestId("thesis-role")).toHaveText(["Taker, bought NO"]);
  await expect(texts(page)).toHaveText([TRADE.makerThesis, TRADE.makerThesis2, TRADE.takerThesis, "I took the other side."]);
  expect(contentPaths(api.requests)).toEqual(paths(noteHash(1), noteHash(2), noteHash(3), detailHash(0xa), detailHash(0xb)));
});

test("a detail is read only for a note that belongs to its answer and carries no trade reasoning itself", async ({ page }) => {
  const api = await stubApi(page, {
    ...liveRoutes(),
    ...note(1, { tradeTheses: { takerThesis: "From the note itself." }, detail: detailHash(0xa) }),
    // Signed for another window: neither its own reasoning nor its document is this answer's.
    ...note(2, { day: 2, detail: detailHash(0xb), tradeTheses: trade("Another window's trade.") }),
    ...note(3, { detail: `0x${"0".repeat(64)}` }),
  });
  await page.goto(live);
  await expect(reasoning(page).getByTestId("reasoning-answer").nth(1)).toHaveAttribute("data-note", "unreadable");
  await expect(texts(page)).toHaveText(["From the note itself."]);
  // Without a taker side the label is plain.
  await expect(block(page).getByTestId("thesis-role")).toHaveText(["Taker"]);
  await expect(groups(page)).toContainText(`Published by ${SHORT[0]}`);
  await expect(page.locator("main")).not.toContainText("Another window's trade.");
  expect(contentPaths(api.requests)).toEqual(paths(noteHash(1), noteHash(2), noteHash(3)));
});

test("a window without trade reasoning has no block: missing, unreadable or empty documents say nothing", async ({ page }) => {
  const api = await stubApi(page, {
    ...liveRoutes(),
    ...notes((i) => ({ detail: detailHash(10 + i) })),
    [`/v1/content/${detailHash(10)}`]: { status: 404, body: { error: "NOT_FOUND" } },
    [`/v1/content/${detailHash(11)}`]: { raw: "not a document" },
    [`/v1/content/${detailHash(12)}`]: { body: { schema: "blink.trade-reasoning/0.1", sources: ["raw readings"] } },
  });
  await page.goto(live);
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveCount(3);
  await expect.poll(() => contentPaths(api.requests)).toHaveLength(6);
  // Every response has arrived and been drawn once the network is quiet.
  await page.waitForLoadState("networkidle");
  await expect(block(page)).toHaveCount(0);
  await expect(reasoning(page).getByRole("heading", { level: 4 })).toHaveCount(0);
  await expect(reasoning(page).getByRole("button", { name: "Try again" })).toHaveCount(0);
});

test("a detail that did not load says so, and one Try again reads only what failed", async ({ page }) => {
  let broken = true;
  const once = (failed: StubResponse, then: StubResponse) => (): StubResponse => (broken ? failed : then);
  const api = await stubApi(page, {
    ...liveRoutes(),
    ...note(1, { detail: detailHash(0xa) }),
    ...note(2, { detail: detailHash(0xb) }),
    // The third note itself fails at first, and names a document that another answer's read has already got.
    [`/v1/content/${noteHash(3)}`]: once(
      { status: 503, body: {} },
      { body: agentNote({ summary: SUMMARIES[2], forecaster: FORECASTERS[2], detail: detailHash(0xb) }) },
    ),
    [`/v1/content/${detailHash(0xa)}`]: once({ status: 429, headers: { "retry-after": "12" }, body: {} }, document(trade("Loaded at the second try."))),
    [`/v1/content/${detailHash(0xb)}`]: document(trade("Loaded at once.")),
  });
  await page.goto(live);
  await expect(block(page)).toContainText(`The trade reasoning from ${SHORT[0]} did not load. The API is busy; try again in 12 seconds.`);
  await expect(texts(page)).toHaveText(["Loaded at once."]);
  const retry = reasoning(page).getByRole("button", { name: "Try again" });
  await expect(retry).toHaveCount(1);
  const before = api.requests.length;
  broken = false;
  await retry.click();
  await expect(texts(page)).toHaveText(["Loaded at the second try.", "Loaded at once."]);
  await expect(groups(page).nth(1)).toContainText(`Published by ${SHORT[1]}, ${SHORT[2]}`);
  await expect(block(page)).not.toContainText("did not load");
  await expect(retry).toHaveCount(0);
  expect(contentPaths(api.requests.slice(before))).toEqual(paths(detailHash(0xa), noteHash(3)));
});

test("Try again waits while a document is still being read, though another has already failed", async ({ page }) => {
  let broken = true;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  const api = await stubApi(page, {
    ...liveRoutes(),
    ...note(1, { detail: detailHash(0xa) }),
    ...note(2, { detail: detailHash(0xb) }),
    [`/v1/content/${detailHash(0xa)}`]: async () => {
      await held;
      return document(trade("Held, then loaded."));
    },
    [`/v1/content/${detailHash(0xb)}`]: (): StubResponse => (broken ? { status: 503, body: {} } : document(trade("Loaded at the second try."))),
  });
  await page.goto(live);
  // Every note has been read and one document has failed; only the held document is still being read.
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveText([...SUMMARIES.slice(0, 3)]);
  await expect(block(page)).toContainText(`The trade reasoning from ${SHORT[1]} did not load. The API returned an error.`);
  const retry = reasoning(page).getByRole("button", { name: "Try again" });
  await expect(retry).toHaveCount(0);
  release();
  await expect(texts(page)).toHaveText(["Held, then loaded."]);
  await expect(retry).toHaveCount(1);
  const before = api.requests.length;
  broken = false;
  await retry.click();
  await expect(texts(page)).toHaveText(["Held, then loaded.", "Loaded at the second try."]);
  expect(contentPaths(api.requests.slice(before))).toEqual(paths(detailHash(0xb)));
});

test("when every detail fails, the block says who it was from and Try again brings it", async ({ page }) => {
  let broken = true;
  const api = await stubApi(page, {
    ...liveRoutes(),
    ...notes(() => ({ detail: detailHash(0xa) })),
    [`/v1/content/${detailHash(0xa)}`]: (): StubResponse => (broken ? { abort: true } : document(TRADE)),
  });
  await page.goto(live);
  await expect(block(page)).toContainText(`The trade reasoning from ${SHORT.join(", ")} did not load. The API could not be reached.`);
  await expect(groups(page)).toHaveCount(0);
  expect(api.requests.filter((r) => r.path === `/v1/content/${detailHash(0xa)}`)).toHaveLength(1);
  broken = false;
  await reasoning(page).getByRole("button", { name: "Try again" }).click();
  await expect(texts(page)).toHaveCount(3);
});

test("markup in trade reasoning stays plain text, and only a valid transaction becomes a link", async ({ page }) => {
  const text = '<img src=x onerror="window.pwned=1"> <a href="https://evil.example/a">click</a> [link](https://evil.example/b)\nhttps://evil.example/c';
  const tradeTheses = {
    takerThesis: text,
    fills: [
      { side: "YES", priceBps: 5000, tx: "javascript:alert(1)" },
      { side: "NO", priceBps: 4000 },
      { side: "<b>", priceBps: 4000 },
      { side: "YES", priceBps: 1 },
      { side: "YES", priceBps: 7825 },
    ],
  };
  await stubApi(page, { ...liveRoutes(), ...note(1, { tradeTheses }) });
  await page.goto(live);
  await expect(texts(page)).toHaveText(text, { useInnerText: true });
  await expect(texts(page).locator("*")).toHaveCount(0);
  await expect(block(page).getByRole("listitem")).toHaveText(["NO at 40.0%", "YES at 0.01%", "YES at 78.25%"]);
  await expect(reasoning(page).locator("a, img")).toHaveCount(0);
  await expect(page.locator('a[href*="evil.example"], a[href^="javascript:"]')).toHaveCount(0);
  expect(await page.evaluate(() => "pwned" in window)).toBe(false);
});

test("an earlier window shows its own trade reasoning when it is asked for", async ({ page }) => {
  await stubApi(page, {
    ...liveRoutes(),
    [`/v1/content/${noteHash(4)}`]: { body: agentNote({ summary: SUMMARIES[3], day: 2, tradeTheses: trade("The trade a day before.") }) },
    "/v1/markets/7/forecasts": forecastsByWindow({
      [windowIdOfDay(3)]: forecastsBody([forecastView({ n: 1 })]),
      [windowIdOfDay(2)]: forecastsBody([forecastView({ n: 4, windowId: windowIdOfDay(2), receivedAt: FIRST_DEADLINE })]),
    }),
  });
  await page.goto(live);
  await expect(reasoning(page).getByTestId("reasoning-text")).toHaveCount(1);
  await expect(block(page)).toHaveCount(0);
  await reasoning(page).getByRole("button", { name: "Show an earlier window" }).click();
  await expect(texts(page)).toHaveText(["The trade a day before."]);
  await expect(block(page)).toHaveCount(1);
});

for (const size of [{ width: 375, height: 812 }, { width: 320, height: 640 }]) {
  test(`at ${size.width} px long unbroken words and line breaks stay inside the trade reasoning's boxes`, { tag: "@own-size" }, async ({ page }) => {
    await page.setViewportSize(size);
    const long = `Long${"unbroken".repeat(120)}`;
    const tradeTheses = { ...TRADE, makerThesis: long, takerThesis: `a${"\n".repeat(1998)}b` };
    await stubApi(page, { ...liveRoutes(), ...notes(() => ({ tradeTheses })) });
    await page.goto(live);
    await expect(texts(page)).toHaveCount(3);
    const overflow = await page.evaluate(() => {
      const out: string[] = [];
      for (const el of Array.from(window.document.querySelectorAll('[data-testid="trade-reasoning"], [data-testid="trade-reasoning"] *'))) {
        const r = el.getBoundingClientRect();
        if (r.right > window.innerWidth + 0.5 || el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) out.push(`${el.tagName} ${el.textContent!.slice(0, 40)}`);
      }
      return { out, page: window.document.documentElement.scrollWidth - window.innerWidth };
    });
    expect(overflow).toEqual({ out: [], page: 0 });
    for (const box of await texts(page).all()) await expect(box).toHaveAttribute("dir", "auto");
    const tall = block(page).getByRole("group", { name: `Trade reasoning: Taker, bought YES, published by ${SHORT.join(", ")}` });
    // In whole layout pixels: a measured box carries float noise in some engines.
    expect(await tall.evaluate((el) => (el as HTMLElement).offsetHeight)).toBeLessThanOrEqual(640);
    expect(await tall.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(10_000);
    // The keyboard reaches the box, shows where it is and scrolls it.
    await expect(tall).toHaveAttribute("tabindex", "0");
    await tall.focus();
    await expect(tall).toBeFocused();
    await expect(tall).toHaveCSS("outline-style", "solid");
    await page.keyboard.press("End");
    await expect.poll(() => tall.evaluate((el) => el.scrollTop)).toBeGreaterThan(10_000);
    // A fill's link is reached by the keyboard as well.
    await block(page).getByRole("link").first().focus();
    await expect(block(page).getByRole("link").first()).toBeFocused();
  });
}

test("nothing but the API is requested until a transaction link is followed", async ({ page }) => {
  const outside: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.origin !== API_ORIGIN && url.hostname !== "127.0.0.1") outside.push(r.url());
  });
  await page.route(`${EXPLORER}**`, (route) => route.fulfill({ contentType: "text/html", body: "<title>tx</title>" }));
  await stubApi(page, { ...liveRoutes(), ...notes(() => ({ tradeTheses: TRADE })) });
  await page.goto(live);
  await expect(block(page).getByRole("link")).toHaveCount(2);
  await page.waitForLoadState("networkidle");
  expect(outside).toEqual([]);
  await block(page).getByRole("link").first().click();
  await expect(page).toHaveURL(`${EXPLORER}${tx("1")}`);
});
