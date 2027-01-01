import { defineConfig } from "@playwright/test";

// The walk of the deployed site (`pnpm walk:site`, and the `walk` job of .github/workflows/pages.yml
// after each deploy). It starts no server and stubs nothing. SITE_URL walks another address. The
// video and the screenshots are kept whether it passes or not: they are what a person looks at.
const SITE_URL = process.env["SITE_URL"] ?? "https://blinkmarket.xyz";
// Chromium, unlike Node's tools, does not read the proxy from the environment.
const proxy = process.env["HTTPS_PROXY"];

export default defineConfig({
  testDir: ".",
  testMatch: "*.live.ts",
  // One visitor at a time, as the public API limits what one address may read.
  workers: 1,
  // The walk takes under a minute; a deploy can take ten more to reach every cache (see walk.live.ts).
  timeout: 900_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  outputDir: "../../test-results/site-walk",
  use: {
    browserName: "chromium",
    baseURL: SITE_URL,
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    video: "on",
    // The walk takes its own pictures of each page; this one is of the step that failed.
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    ...(proxy ? { proxy: { server: proxy, bypass: "127.0.0.1" } } : {}),
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
    { name: "phone", use: { viewport: { width: 375, height: 812 } } },
  ],
});
