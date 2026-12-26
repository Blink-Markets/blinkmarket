import { defineConfig } from "@playwright/test";

// The website against the real local stack, with no stubbed response (`pnpm test:browsers:live`).
// Apart from tests/browser/playwright.config.ts: it starts no server of its own, since the site is
// built for the API address of the stack that the test starts, and its files end in `.live.ts`, which
// that suite does not match. Chromium only: the other engines are covered by the stubbed suite.
export default defineConfig({
  testDir: ".",
  testMatch: "*.live.ts",
  // One stack at a time: the worker listens on a fixed port.
  workers: 1,
  // The browser steps only; the stack and the site build have their own limit in the fixture.
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  outputDir: "../../../test-results/live-stack",
  use: { browserName: "chromium", screenshot: "only-on-failure", trace: "retain-on-failure" },
});
