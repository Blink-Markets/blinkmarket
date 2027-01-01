import { expect, test as base } from "@playwright/test";
import { walkSite, watchPage } from "./walk.ts";

// The walk (walk.ts) over the deployed site, with the real API behind it: `pnpm walk:site`.

const API_URL = process.env["API_URL"] ?? "https://api.blinkmarket.xyz";
/** The build that was deployed. The pages.yml job sets it; without it the walk takes what is served. */
const BUILD_ID = process.env["SITE_BUILD_ID"];
/** GitHub Pages lets a cache keep a page for ten minutes, so an old page can be served that long. */
const CACHE_MS = 11 * 60_000;
/** A page for each step of the walk, as the address bar has it. */
const PAGES = ["/", "/markets/", "/markets/live/", "/dashboard/", "/docs/"];

const test = base.extend<{ problems: string[] }>({
  /** What `watchPage` sees. A walk that fails prints it, with the API's health, which says where to look first. */
  problems: async ({ page, request }, use, info) => {
    const problems = await watchPage(page);
    await use(problems);
    if (info.status === info.expectedStatus) return;
    const health = await request.get(`${API_URL}/v1/health`).then(
      async (response) => `${response.status()} ${(await response.text()).slice(0, 500)}`,
      (error: Error) => error.message,
    );
    console.error(`the API's health after the failure: ${health}\nproblems on the page:\n${problems.join("\n") || "none"}`);
  },
});

test("a visitor finds a market, opens it, looks up its creator and reads the docs", async ({ page, request, baseURL, problems }, info) => {
  await test.step("the site serves the build that was deployed", async () => {
    if (BUILD_ID === undefined) return;
    // Every page has an empty text in it.
    expect(BUILD_ID, "SITE_BUILD_ID").toMatch(/^[\w-]{8,}$/);
    // A connection that breaks is asked again, like an old page, until the time is up.
    const serves = (path: string) =>
      request.get(path).then(
        async (response) => ((await response.text()).includes(BUILD_ID) ? "new" : `old: ${path}`),
        (error: Error) => `${path}: ${error.message}`,
      );
    await expect
      .poll(() => Promise.all(PAGES.map(serves)), { timeout: CACHE_MS, intervals: [5_000] })
      .toEqual(PAGES.map(() => "new"));
  });
  await walkSite({ page, request, info, siteUrl: baseURL!.replace(/\/$/, ""), apiUrl: API_URL, problems });
});
