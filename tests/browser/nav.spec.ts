import { expect, test } from "@playwright/test";

test("docs sidebar details is collapsible on mobile", async ({ page }, info) => {
  test.skip(!info.project.name.endsWith("-mobile"), "375px projects only");
  await page.goto("./docs/concepts");
  const details = page.locator("details.docs-nav");
  await expect(details).toHaveJSProperty("open", false);
  await details.locator("summary").click();
  await expect(details).toHaveJSProperty("open", true);
});

test("nav links visible at desktop and mobile widths", async ({ page }, info) => {
  await page.goto("./");
  const nav = page.getByRole("navigation", { name: "Primary" });
  await expect(nav.getByRole("link", { name: "Advantages" })).toHaveCount(0);
  if (info.project.name.endsWith("-mobile")) {
    // On mobile the nav sits behind the Menu button until it is tapped.
    await page.getByRole("button", { name: "Menu" }).click();
    await expect(page.getByRole("button", { name: "Menu" })).toHaveAttribute("aria-expanded", "true");
  }
  for (const name of ["Markets", "How it works", "Team", "Docs"]) {
    await expect(nav.getByRole("link", { name })).toBeVisible();
  }
  await expect(nav.getByRole("link", { name: "GitHub" })).toHaveCount(0);
});

test("prefetching the Team page does not download its photos", async ({ page }, info) => {
  const photos: string[] = [];
  page.on("request", (request) => {
    if (/\/team\/[^/]+\.(png|jpg|webp)$/.test(new URL(request.url()).pathname)) photos.push(request.url());
  });
  // The payload of the Team page itself: the one that lists what to preload for it.
  const prefetch = page.waitForResponse((response) => {
    const segment = response.request().headers()["next-router-segment-prefetch"] ?? "";
    return segment.startsWith("/team/") && segment.endsWith("__PAGE__");
  });
  await page.goto("./");
  // On mobile the Team link is only on screen, and so only prefetched, once the menu is open.
  if (info.project.name.endsWith("-mobile")) await page.getByRole("button", { name: "Menu" }).click();
  const payload = await (await prefetch).text();
  // The browser has acted on the payload once the preload of the Team page's own stylesheet is in the document.
  const stylesheets = [...payload.matchAll(/HL\["([^"]+\.css[^"]*)","style"/g)].map((match) => match[1]!);
  expect(stylesheets.length).toBeGreaterThan(0);
  for (const stylesheet of stylesheets) await expect(page.locator(`link[href="${stylesheet}"]`).first()).toBeAttached();
  expect(photos).toEqual([]);

  // The photos still load when the page is opened.
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Team" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("The people behind Blink");
  const images = page.locator("article img");
  await expect(images).toHaveCount(4);
  for (const image of await images.all()) {
    await image.scrollIntoViewIfNeeded();
    await expect(image).toHaveJSProperty("complete", true);
    await expect(image).not.toHaveJSProperty("naturalWidth", 0);
  }
});

test("the phone menu takes the keyboard focus, keeps Tab inside, and gives the focus back when it closes", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("./team");
  const menu = page.getByRole("button", { name: "Menu" });
  const nav = page.getByRole("navigation", { name: "Primary" });
  const close = nav.getByRole("button", { name: "Close" });
  await menu.focus();
  await page.keyboard.press("Enter");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(nav.getByRole("link", { name: "Docs" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(nav.getByRole("link", { name: "Markets" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(close).toBeHidden();
});

test("the phone menu closes when the window grows past its width, and Tab works on the page again", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 700 });
  await page.goto("./team");
  const nav = page.getByRole("navigation", { name: "Primary" });
  await page.getByRole("button", { name: "Menu" }).click();
  await expect(nav.getByRole("button", { name: "Close" })).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator("header button[aria-controls=primary-nav]")).toHaveAttribute("aria-expanded", "false");
  // From the last link of the header, Tab goes on into the page.
  await nav.getByRole("link", { name: "Docs" }).focus();
  await page.keyboard.press("Tab");
  await expect(nav.locator(":focus")).toHaveCount(0);
  await expect(page.locator(":focus")).toHaveCount(1);
  // Back at the narrow width the menu is closed.
  await page.setViewportSize({ width: 640, height: 700 });
  await expect(nav.getByRole("button", { name: "Close" })).toBeHidden();
});

test("the team photos are webp copies of the size they are drawn in, below 75 KB each", async ({ page }, info) => {
  await page.goto("./team");
  const images = page.locator("article img");
  await expect(images).toHaveCount(4);
  for (const image of await images.all()) {
    await image.scrollIntoViewIfNeeded();
    await expect(image).toHaveJSProperty("complete", true);
    await expect(image).toHaveAttribute("loading", "lazy");
    await expect(image).toHaveAttribute("alt", /\S/);
    await expect(image).toHaveAttribute("width", /^\d+$/);
    await expect(image).toHaveAttribute("height", /^\d+$/);
    const drawn = await image.evaluate((el: HTMLImageElement) => ({ src: el.currentSrc, box: el.getBoundingClientRect().width }));
    expect(drawn.src).toMatch(/-\d+\.webp$/);
    // The screen has one device pixel per CSS pixel here, so the smallest copy that is wide enough is right.
    expect(Number(/-(\d+)\.webp$/.exec(drawn.src)![1]), drawn.src).toBeGreaterThanOrEqual(Math.floor(drawn.box));
    const body = await (await page.request.get(drawn.src)).body();
    expect(body.length, drawn.src).toBeLessThan(75 * 1024);
    // Every width the page offers exists, and the widest is enough for a screen of two device pixels.
    const set = await image.evaluate((el) => el.parentElement!.querySelector("source")!.srcset);
    const widths = set.split(",").map((part) => part.trim().split(" "));
    for (const [url] of widths) expect((await page.request.get(url!)).status(), url).toBe(200);
    if (info.project.name.endsWith("-desktop")) expect(Math.max(...widths.map(([, w]) => parseInt(w!)))).toBeGreaterThanOrEqual(2 * drawn.box);
  }
});

test("the docs sidebar fetches a page when its link is reached, not all of them at once", async ({ page }) => {
  // On a phone the sidebar is folded.
  await page.setViewportSize({ width: 1440, height: 900 });
  const fetched = new Set<string>();
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.resourceType() === "fetch" && path.includes("/docs/")) fetched.add(/\/docs\/([a-z]+)/.exec(path)?.[1] ?? "");
  });
  await page.goto("./docs");
  await page.waitForLoadState("networkidle");
  expect(fetched.has("juror"), [...fetched].join()).toBe(false);
  await page.locator("nav.docs-nav, .docs-nav").getByRole("link", { name: "Juror", exact: true }).hover();
  await expect.poll(() => fetched.has("juror")).toBe(true);
});

test("the text is set in Geist, with this site's own stand-in next in line", async ({ page }) => {
  await page.goto("./team");
  const families = await page.evaluate(async () => {
    await document.fonts.ready;
    return { sans: getComputedStyle(document.body).fontFamily, loaded: [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/"/g, "")) };
  });
  expect(families.sans.replace(/"/g, "")).toMatch(/^Geist, Geist Stand-in, /);
  expect(families.loaded).toEqual(expect.arrayContaining(["Geist", "Geist Mono"]));
});

for (const width of [320, 390, 600, 768, 1024, 1440]) {
  const beside = width <= 640;
  test(`at ${width} px each team photo is ${beside ? "left of the details, which take the rest of the row" : "above the details, as wide as they are"}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("./team");
    const members = page.locator("article");
    await expect(members).toHaveCount(4);
    for (const member of await members.all()) {
      const [row, photo, details] = await Promise.all(
        [member, member.locator("img"), member.locator("div:has(> h2)")].map(async (part) => (await part.boundingBox())!),
      );
      expect(photo!.x).toBeCloseTo(row!.x, 0);
      expect(details!.x + details!.width).toBeCloseTo(row!.x + row!.width, 0);
      expect(photo!.height).toBeCloseTo(photo!.width, 0);
      if (beside) {
        const gap = details!.x - (photo!.x + photo!.width);
        expect(gap).toBeGreaterThanOrEqual(12);
        expect(gap).toBeLessThanOrEqual(24);
        expect(details!.y).toBeCloseTo(photo!.y, 0);
      } else {
        expect(photo!.width).toBeCloseTo(details!.width, 0);
        expect(details!.y).toBeGreaterThanOrEqual(photo!.y + photo!.height - 1);
      }
    }
  });
}
