import { expect, test, type APIRequestContext, type Page, type Request, type TestInfo } from "@playwright/test";

// What a visitor does on the site: home, the markets, one market, its creator's dashboard, the docs.
// Each page is compared with what the API answers at the same moment, so a new market or a new price
// does not fail the walk. It only reads: a request that could write is stopped and fails it.
//
// walk.live.ts takes it over the deployed site after each deploy. tests/alpha/web-live takes it over
// the local stack on a pull request, so a change that the walk has to follow shows before the merge.

interface Item {
  market: { marketId: string; creator: string; closeAt: number };
  spec: { ok: true; spec: { title: string } } | { ok: false };
}

/** A title that a page can be searched for. Anyone writes one, and the API takes a line break or a single space too. */
const readable = (item: Item): item is Item & { spec: { ok: true } } => item.spec.ok && /^(?=.*[\p{L}\p{N}]).+$/u.test(item.spec.spec.title);

/** As many markets as the API takes in one question about their forecasts. */
const MAX_IDS = 20;

/** As the site writes a time. Written here, so that the site's own formatter is under test. */
function utcText(seconds: number) {
  const iso = new Date(seconds * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** The API's answer for an address that never forecast, and for a document nobody uploaded: the page says so. */
const NO_RECORD = /^\/v1\/(forecasters\/0x[0-9a-f]{40}|content\/0x[0-9a-f]{64})$/i;

/** From here on, what goes wrong on the page that no step of the walk asks about. */
export async function watchPage(page: Page): Promise<string[]> {
  const problems: string[] = [];
  await page.route("**/*", async (route) => {
    const request = route.request();
    // HEAD is how the router looks at a page before it fetches it.
    if (["GET", "HEAD"].includes(request.method())) return route.continue();
    problems.push(`${request.method()} ${request.url()} was stopped`);
    await route.abort();
  });
  page.on("pageerror", (error) => problems.push(`uncaught: ${error.message}`));
  page.on("response", (response) => {
    if (response.status() === 404 && NO_RECORD.test(new URL(response.url()).pathname)) return;
    if (response.status() >= 400) problems.push(`${response.status()} ${response.url()}`);
  });
  page.on("requestfailed", (request) => {
    // A page that is left stops what it was still reading.
    const why = request.failure()?.errorText;
    if (why !== "net::ERR_ABORTED") problems.push(`${why} ${request.url()}`);
  });
  return problems;
}

interface Walk {
  page: Page;
  request: APIRequestContext;
  info: TestInfo;
  /** Origins, without a slash at the end. */
  siteUrl: string;
  apiUrl: string;
  /** What `watchPage` returned for this page. */
  problems: string[];
}

export async function walkSite({ page, request, info, siteUrl, apiUrl, problems }: Walk): Promise<void> {
  /**
   * What the API answers to the site's own read of the list, which its rows have to show. It is asked the same at the
   * same moment: the browser does not always have a body after the page has read it, since it can count that read as
   * aborted. The page's read is left alone, because one that the test answers is not held to the API's CORS headers.
   */
  const listRead = async () => {
    const asked = await page.waitForRequest((each: Request) => each.method() === "GET" && each.url().startsWith(`${apiUrl}/v1/markets?`));
    const answer = await request.get(asked.url());
    expect(answer.status(), asked.url()).toBe(200);
    return ((await answer.json()) as { items: Item[] }).items;
  };
  // What the page still waits for from the API, and when that last changed.
  const waits = new Set<Request>();
  let changed = Date.now();
  page.on("request", (each) => {
    if (!each.url().startsWith(`${apiUrl}/`)) return;
    waits.add(each);
    changed = Date.now();
  });
  const ended = (each: Request) => {
    if (waits.delete(each)) changed = Date.now();
  };
  page.on("requestfinished", ended);
  page.on("requestfailed", ended);
  let shot = 0;
  const look = async (name: string) => {
    // What is still moving is shown as it ends up; the video has the movement.
    await page.screenshot({ path: info.outputPath(`${++shot}-${name}.png`), animations: "disabled" });
  };
  /**
   * The page has read all it reads, and could show it: no part says that it reads, no read is open, and none began or
   * ended for half a second, in which the page draws it. A part that could not be read offers "Try again", also for an
   * answer with status 200 that the site does not take, as of an API of another version. A note or a document that is not
   * there has words of its own.
   */
  const allRead = async () => {
    await expect(page.getByRole("status").filter({ hasText: /^Reading the / }).or(page.locator('[data-note="reading"]'))).toHaveCount(0);
    // After that, since nothing on the page says that a document which a note names is being read: the page asks for it
    // before it draws the note.
    const reads = () => (waits.size > 0 ? [...waits].map((each) => each.url()) : Date.now() - changed < 500 ? ["one ended just now"] : []);
    await expect.poll(reads, { message: "the reads that are still open", intervals: [100] }).toEqual([]);
    await expect(page.getByRole("button", { name: "Try again" }), "parts of the page that could not be read").toHaveCount(0);
  };
  const open = async (name: string) => {
    const menu = page.getByRole("button", { name: "Menu" });
    const nav = page.getByRole("navigation", { name: "Primary" });
    // Below the width where the links go into the menu, the button is there.
    const phone = await menu.isVisible();
    if (phone) await menu.click();
    await nav.getByRole("link", { name }).click();
    // The menu slides away over the page that opens.
    if (phone) await expect(nav.getByRole("button", { name: "Close" })).toBeHidden();
  };
  const heading = page.getByRole("heading", { level: 1 });

  await test.step("home lists the newest markets", async () => {
    const read = listRead();
    await page.goto(`${siteUrl}/`);
    await expect(heading).toBeVisible();
    await look("home");
    const section = page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Testnet markets" }) });
    await section.scrollIntoViewIfNeeded();
    const items = await read;
    const links = section.getByTestId("live-market-row").getByRole("link");
    expect(items.length, "the API has markets to show").toBeGreaterThan(0);
    await expect(links).toHaveCount(Math.min(items.length, 3));
    for (const [at, item] of items.entries()) if (readable(item)) await expect(links.nth(at)).toHaveText(item.spec.spec.title);
    await allRead();
    await look("home-markets");
  });

  const item = await test.step("the list shows what the API returned, newest first", async () => {
    const read = listRead();
    await open("Markets");
    await expect(heading).toHaveText("Markets");
    const items = await read;
    const ids = items.map(({ market }) => Number(market.marketId));
    expect(ids, "the site asks for the newest first").toEqual([...ids].sort((a, b) => b - a));
    const rows = page.getByTestId("live-market-row");
    const links = rows.getByRole("link");
    for (const [at, item] of items.slice(0, 5).entries())
      if (readable(item)) await expect(links.nth(at)).toHaveText(item.spec.spec.title);
    await allRead();
    await look("markets");
    // The newest with a consensus, if there is one: its page also reads the answers and their notes. A new market has
    // none before its first window closes, and its page does not say when it could not read its windows. The API says
    // which one that is, and not the page, which may be wrong about it.
    const answer = await request.get(`${apiUrl}/v1/markets/freshness?ids=${ids.slice(0, MAX_IDS).join(",")}&windows=4`);
    expect(answer.status(), answer.url()).toBe(200);
    const forecasts = ((await answer.json()) as { items: { marketId: string; consensusBps: number | null }[] }).items;
    const consensusOf = new Map(forecasts.map(({ marketId, consensusBps }) => [marketId, consensusBps]));
    const choice = items.slice(0, MAX_IDS).flatMap((each, at) => (readable(each) ? [{ ...each, at, consensusBps: consensusOf.get(each.market.marketId) ?? null }] : []));
    const first = choice.find(({ consensusBps }) => consensusBps !== null) ?? choice[0];
    expect(first, "a market with a readable text").toBeDefined();
    const consensus = first!.consensusBps === null ? null : `${(first!.consensusBps / 100).toFixed(1)}%`;
    if (consensus !== null) await expect(rows.nth(first!.at).getByTestId("live-row-consensus")).toContainText(consensus);
    return { ...first!, consensus };
  });
  const { title } = item.spec.spec;

  await test.step("a market opens from the list, and again from its address", async () => {
    await page.locator(`a[href$="?id=${item.market.marketId}"]`).first().click();
    await expect(heading).toHaveText(title);
    // Also because a read that a reload cuts off never ends.
    await allRead();
    await page.reload();
    await expect(heading).toHaveText(title);
    await expect(page.getByTestId("live-fact-close")).toContainText(utcText(item.market.closeAt));
    await expect(page.getByTestId("live-state")).not.toBeEmpty();
    if (item.consensus !== null) await expect(page.getByTestId("live-consensus")).toHaveText(item.consensus);
    await allRead();
    await look("market");
  });

  await test.step("the creator's address shows the market on the dashboard", async () => {
    await open("Dashboard");
    await page.getByLabel("Agent's wallet address").fill(item.market.creator);
    await page.getByRole("button", { name: "Show" }).click();
    await expect(page.getByTestId("agent-card").or(page.getByTestId("agent-error"))).toBeVisible();
    await expect(page.getByTestId("agent-error")).toHaveCount(0);
    await page.getByRole("tab", { name: /^Markets created/ }).click();
    // The list starts with the latest close and shows six. A longer one has a search field.
    const search = page.getByRole("searchbox");
    await expect(page.getByTestId("agent-created").first()).toBeVisible();
    if (await search.isVisible()) await search.fill(title);
    await expect(page.getByTestId("agent-created").locator(`a[href$="?id=${item.market.marketId}"]`)).toHaveText(title);
    await allRead();
    await look("dashboard");
  });

  await test.step("the docs open, and their list for agents", async () => {
    await open("Docs");
    await expect(page.locator(".docs-article").getByRole("heading").first()).toBeVisible();
    await look("docs");
    const list = await request.get(`${siteUrl}/llms.txt`);
    expect(list.status()).toBe(200);
    expect(await list.text()).toContain("/docs/");
  });

  expect(problems, "requests and errors no step asked about").toEqual([]);
}
