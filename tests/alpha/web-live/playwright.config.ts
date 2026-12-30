import { defineConfig } from "@playwright/test";

// The website against the real local stack, with no stubbed response (`pnpm test:browsers:live`).
// Apart from tests/browser and its config: it starts no server of its own, since the site is built
// for the API address of the stack that the test starts, and it needs PostgreSQL, as the other files of
// tests/alpha do. Chromium only: the other engines are covered by the stubbed suite.
export default defineConfig({
  testDir: ".",
  testMatch: "*.live.ts",
  // One stack at a time: each starts every service and builds the site.
  workers: 1,
  // The browser steps only; the stack and the site build have their own limit in the fixture.
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  outputDir: "../../../test-results/live-stack",
  use: { browserName: "chromium", screenshot: "only-on-failure", trace: "retain-on-failure" },
});
