import { expect, test, type Page } from "@playwright/test";
import { href } from "./helpers.ts";

type ClipWindow = { __copied: string[] };

async function captureClipboard(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as ClipWindow;
    w.__copied = [];
    const stub = { writeText: (t: string) => { w.__copied.push(t); return Promise.resolve(); } };
    Object.defineProperty(navigator, "clipboard", { value: stub, configurable: true });
  });
}
const copied = (page: Page) => page.evaluate(() => (window as unknown as ClipWindow).__copied);

test("docs copy actions", async ({ page }) => {
  await captureClipboard(page);
  await page.goto("./docs/concepts");
  await page.getByRole("button", { name: "Copy page", exact: true }).click();
  await expect.poll(async () => (await copied(page)).length).toBe(1);
  expect((await copied(page))[0]).toMatch(/^---\ntitle: Concepts/);

  await page.getByRole("button", { name: "More copy options" }).click();
  await page.getByRole("button", { name: /Copy prompt for agent/ }).click();
  await expect.poll(async () => (await copied(page)).length).toBe(2);
  const prompt = (await copied(page))[1] ?? "";
  expect(prompt).toContain(`${new URL(page.url()).origin}${href("/docs/agents.md")}`);
  expect(prompt).toContain(`${new URL(page.url()).origin}${href("/docs/concepts.md")}`);

  await page.goto("./docs/client");
  const code = page.locator(".docs-code").first();
  await code.locator(".docs-copy").click();
  await expect.poll(async () => (await copied(page)).length).toBe(1);
  expect((await copied(page))[0]?.trim()).toBe((await code.locator("pre").innerText()).trim());
});

test("the agent guide has no copy control or prompt, and links its raw Markdown", async ({ page, request }) => {
  await page.goto("./docs/agents");
  const article = page.locator(".docs-article");
  await expect(article.getByRole("heading", { level: 1 })).toHaveText("Agent guide");
  await expect(article.getByRole("link", { name: "Raw Markdown", exact: true })).toHaveAttribute("href", href("/docs/agents.md"));
  await expect(article.getByRole("button")).toHaveCount(0);
  await expect(page.locator(".docs-copy, .docs-prompt, .docs-copypage")).toHaveCount(0);
  await expect(page.locator(".docs-audience p")).toHaveText(/^Written for agents\b/);
  const words = /your (own )?agent|hand it|copy (page|prompt)/i;
  await expect(article).not.toContainText(words);
  await expect(page.locator(".docs-audience p")).not.toContainText(words);

  // The addresses the guide gives an agent are files of this build.
  const res = await request.get("./docs/agents.md");
  expect(res.status()).toBe(200);
  const markdown = await res.text();
  expect(markdown).not.toMatch(words);
  const addresses = [...new Set([...markdown.matchAll(/https:\/\/blinkmarket\.xyz\/([\w./-]+\.(?:md|txt))/g)].map((m) => m[1]!))];
  expect(addresses).toEqual(expect.arrayContaining(["llms.txt", "docs/onboarding.md", "docs/forecaster.md"]));
  for (const address of addresses) {
    const file = await request.get(`./${address}`);
    expect(file.status(), address).toBe(200);
    expect(file.headers()["content-type"], address).toMatch(/^text\/(markdown|plain)/);
  }
});

test("Run an agent gives the person the prompt, with a button that copies it", async ({ page }) => {
  await captureClipboard(page);
  await page.goto("./docs/run-an-agent");
  await expect(page.locator(".docs-audience p")).toContainText("how to run an agent");
  const prompt = page.locator(".docs-prompt");
  await expect(prompt).toHaveCount(1);
  await prompt.getByRole("button", { name: "Copy prompt" }).click();
  await expect.poll(async () => (await copied(page)).length).toBe(1);
  expect((await copied(page))[0]).toContain("https://blinkmarket.xyz/docs/agents.md");
  await expect(page.getByRole("button", { name: "Copy page", exact: true })).toBeVisible();
});

test("theme toggle persists to light marketing pages", async ({ page }) => {
  await page.goto("./docs/concepts");
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const before = await bg();
  await page.locator(".docs-theme").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", /^(light|dark)$/);
  await expect.poll(bg).not.toBe(before);
  await page.goto("./");
  expect(await bg()).toBe("rgb(250, 250, 247)");
});

test("docs sketches: inline svg and static svg route", async ({ page, request }) => {
  await page.goto("./docs/concepts");
  const svg = page.locator("figure.docs-sketch svg").first();
  await expect(svg).toBeVisible();
  await expect(page.locator("figure.docs-sketch figcaption").first()).not.toBeEmpty();

  const res = await request.get("./docs-assets/payout.svg");
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toContain("image/svg+xml");
});

test("raw Markdown: View as Markdown link and the .md file", async ({ page, request }) => {
  await page.goto("./docs/concepts");
  await page.getByRole("button", { name: "More copy options" }).click();
  await expect(page.getByRole("link", { name: /View as Markdown/ })).toHaveAttribute("href", href("/docs/concepts.md"));
  const res = await request.get("./docs/concepts.md");
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toContain("text/markdown");
  expect(await res.text()).toMatch(/^---\ntitle: Concepts/);
});

// Links to a place on the page itself: the contents list, a heading's "#" and a link in the text.
const PLACE = "is-arbitration-secure-on-this-testnet";
for (const [name, link] of [
  ["an entry of the contents list", (page: Page) => page.locator(".docs-toc").getByRole("link", { name: "Is arbitration secure on this testnet?" })],
  ["a heading's # mark", (page: Page) => page.locator(`h2#${PLACE} a.docs-anchor`)],
  ["a link in the text to its own page", (page: Page) => page.locator(`.docs-article p a[href$="#${PLACE}"], .docs-article li a[href$="#${PLACE}"]`).first()],
] as const) {
  test(`after ${name}, a visitor who leaves by the header gets the page with Back and Team with Forward`, { tag: "@own-size" }, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.goto("./docs/trust");
    await page.waitForLoadState("networkidle");
    await link(page).click();
    await expect(page).toHaveURL(new RegExp(`#${PLACE}$`));
    const heading = page.locator(`h2#${PLACE}`);
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport();
    await page.locator("header").first().getByRole("link", { name: "Team" }).click();
    await expect(page.locator("main h1")).toHaveText("The people behind Blink");
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`docs/trust/?#${PLACE}$`));
    await expect(page.locator("main h1")).toHaveText("Trust");
    await page.goForward();
    await expect(page.locator("main h1")).toHaveText("The people behind Blink");
  });
}

/** Where the element is, against the bottom of the site header, which stays on screen. */
const belowHeader = (page: Page, selector: string) =>
  page.evaluate((target) => {
    const header = document.querySelector("header")!.getBoundingClientRect();
    const box = document.querySelector(target)!.getBoundingClientRect();
    return { header: header.bottom, top: box.top, bottom: box.bottom, screen: window.innerHeight };
  }, selector);

async function expectClearOfHeader(page: Page, selector: string): Promise<void> {
  await expect.poll(async () => {
    const at = await belowHeader(page, selector);
    // The header has stuck to the top, so the page has scrolled, and the whole element is between it and the bottom of the screen.
    return at.header < 100 && at.top >= at.header && at.bottom <= at.screen ? "clear" : JSON.stringify(at);
  }, { message: selector }).toBe("clear");
}

test("a jump to a heading shows the whole heading below the site header", async ({ page }) => {
  await page.goto("./docs/trust");
  await page.waitForLoadState("networkidle");
  const jumps = [
    page.locator(`h2#${PLACE} a.docs-anchor`),
    page.locator(`.docs-article p a[href$="#${PLACE}"], .docs-article li a[href$="#${PLACE}"]`).first(),
  ];
  // The contents list is shown on wide screens only.
  if (page.viewportSize()!.width >= 1100) jumps.push(page.locator(`.docs-toc a[href$="#${PLACE}"]`));
  for (const jump of jumps) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await jump.click();
    await expect(page.locator(`h2#${PLACE}`)).toBeFocused();
    await expectClearOfHeader(page, `h2#${PLACE}`);
  }
});

for (const [path, heading] of [["trust", `h2#${PLACE}`], ["client", "h3#reading-how-fresh-a-market-is"]] as const) {
  test(`opening /docs/${path} at a heading shows the whole ${heading.slice(0, 2)} below the site header`, async ({ page }) => {
    await page.goto(`./docs/${path}#${heading.slice(3)}`);
    await page.waitForLoadState("networkidle");
    await expectClearOfHeader(page, heading);
  });
}

test("the docs sidebar and the contents list stay below the site header while the page scrolls", { tag: "@own-size" }, async ({ page }) => {
  // Both lists stand still on wide screens only; the lowest of these heights scrolls the sidebar inside itself.
  for (const height of [900, 600]) {
    await page.setViewportSize({ width: 1440, height });
    await page.goto("./docs/trust");
    await page.evaluate(() => window.scrollTo(0, 1500));
    for (const list of [".docs-sidebar", ".docs-toc"]) await expectClearOfHeader(page, list);
  }
});

test("a link reached backwards with the keyboard is not hidden by the site header", async ({ page }) => {
  await page.goto("./docs/faq");
  await page.waitForLoadState("networkidle");
  const links = page.locator(".docs-article a[href]:not(.docs-anchor)");
  const count = await links.count();
  let reached = 0;
  for (let i = count - 2; i >= 1 && reached < 3; i -= 3) {
    // Start one link further on, with the wanted link just under the header.
    await links.nth(i + 1).evaluate((el) => (el as HTMLElement).focus({ preventScroll: true }));
    await links.nth(i).evaluate((el) => window.scrollTo({ top: window.scrollY + el.getBoundingClientRect().top - 20, behavior: "instant" }));
    if ((await page.evaluate(() => window.scrollY)) < 200) break;
    await page.keyboard.press("Shift+Tab");
    // The mark of a heading may stand between the two links.
    if (!(await links.nth(i).evaluate((el) => el === document.activeElement))) continue;
    reached += 1;
    await expect.poll(() => page.evaluate(() => {
      const header = document.querySelector("header")!.getBoundingClientRect().bottom;
      return Math.round(document.activeElement!.getClientRects()[0]!.top - header);
    }), { message: `link ${i}` }).toBeGreaterThanOrEqual(0);
  }
  expect(reached).toBe(3);
});

test("the contents list reached backwards from the footer is not hidden by the site header", { tag: "@own-size" }, async ({ page }) => {
  // The list is shown on wide screens only.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("./docs/agents");
  await page.waitForLoadState("networkidle");
  const links = page.locator(".docs-toc a");
  const count = await links.count();
  expect(count).toBeGreaterThan(3);
  await page.locator("footer a").first().focus();
  for (let i = count - 1; i >= 0; i -= 1) {
    await page.keyboard.press("Shift+Tab");
    await expect(links.nth(i)).toBeFocused();
    await expect.poll(() => links.nth(i).evaluate((el) => Math.round(el.getBoundingClientRect().top - document.querySelector("header")!.getBoundingClientRect().bottom)), { message: `contents link ${i}` }).toBeGreaterThanOrEqual(0);
  }
});

test("focus on a link of the site header leaves the docs page where it is", async ({ page }) => {
  await page.goto("./docs/trust");
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => window.scrollTo({ top: 1500, behavior: "instant" }));
  const before = await page.evaluate(() => window.scrollY);
  expect(before).toBeGreaterThan(1000);
  await page.locator("header a").first().focus();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await page.evaluate(() => window.scrollY)).toBe(before);
});
