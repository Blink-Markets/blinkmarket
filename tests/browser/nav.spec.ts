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
