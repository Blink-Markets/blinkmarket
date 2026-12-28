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
  test(`after ${name}, a visitor who leaves by the header gets the page with Back and Team with Forward`, async ({ page }) => {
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
