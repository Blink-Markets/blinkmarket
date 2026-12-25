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
    if (/\/team\/[^/]+\.(png|jpg)$/.test(new URL(request.url()).pathname)) photos.push(request.url());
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
