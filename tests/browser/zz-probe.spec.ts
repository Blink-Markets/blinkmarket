// Temporary measurement, removed before the pull request.
import { expect, test, type Page } from "@playwright/test";
import { AGENT, accountBody, deploymentBody, fillsBody, listItem, liveRoutes, marketsPageBody, positionsBody } from "./live-fixtures.ts";
import { haveArrived, pageRequests, stubApi, watchErrors } from "./helpers.ts";
test.describe.configure({ retries: 0 });
test.skip(({ browserName }) => browserName !== "webkit", "measures WebKit only");
const account = `/v1/accounts/${AGENT}`;
const hold = (page: Page, ms: number) => page.route((url) => url.searchParams.has("_rsc") || url.pathname.includes("__next."), async (route) => { await new Promise((r) => setTimeout(r, ms)); await route.continue().catch(() => {}); });
async function flow(page: Page, wait: boolean, delay: number, fault?: "before" | "after") {
  const errors = watchErrors(page);
  await stubApi(page, { [account]: { body: accountBody() }, [`${account}/positions`]: { body: positionsBody([]) }, [`${account}/fills`]: { body: fillsBody([]) }, "/v1/deployment": { body: deploymentBody() }, "/v1/markets": { body: marketsPageBody([listItem("7")]) }, [`/v1/forecasters/${AGENT}`]: { body: { address: AGENT, n: 18, meanBrier: 0.12555, weightNumerator: "2489", weightDenominator: "20000" } } });
  if (delay > 0) await hold(page, delay);
  if (fault) await page.addInitScript((f) => { if (location.search.includes("address") === (f === "after")) setTimeout(() => { throw new Error("planted"); }, 50); }, fault);
  const parts = pageRequests(page);
  await page.goto("./dashboard");
  await expect(page.getByTestId("agent-hint")).toBeVisible();
  if (wait) await haveArrived(parts, ["/docs", "/how-it-works", "/markets", "/team"]);
  await page.getByLabel("Agent's wallet address").fill(AGENT);
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page).toHaveURL(/\/dashboard\/?\?address=/);
  await expect(page.getByTestId("agent-role").first()).toBeVisible();
  return errors;
}
for (const wait of [false, true])
  for (const delay of [0, 400])
    for (let i = 0; i < (delay ? 10 : 40); i++)
      test(`probe ${wait ? "new" : "old"} delay=${delay} #${i}`, async ({ page }) => expect(await flow(page, wait, delay)).toEqual([]));
for (const fault of ["before", "after"] as const)
  test(`probe planted error ${fault} is seen`, async ({ page }) => expect((await flow(page, true, 0, fault)).join()).toContain("planted"));
for (const delay of [0, 400])
  for (let i = 0; i < 10; i++)
    test(`probe goto delay=${delay} #${i}`, async ({ page }) => {
      await stubApi(page, liveRoutes());
      if (delay > 0) await hold(page, delay);
      for (const id of ["abc", "0", "-1", "07", ""]) {
        await page.goto(`./markets/live/?id=${id}`);
        await expect(page.getByText("No testnet market with this id")).toBeVisible();
      }
      await page.goto("./markets/live/");
    });
