import { expect, test } from "@playwright/test";

// Throwaway probe of the CI report upload: it fails on purpose. Never merge.
test("probe: the report of a failing browser test is uploaded", async ({ page }) => {
  await page.goto("./docs/concepts", { waitUntil: "load" });
  await expect(page.locator("footer").last()).toBeVisible();
  expect(await page.title(), "deliberate failure: probe of the report upload, never merge").toBe("this title does not exist");
});
