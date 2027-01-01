import { expect, test as base } from "@playwright/test";
import { keccak256, parseEventLogs, toBytes, type Address, type Hex } from "viem";
import { createBlinkClient, forecastTypedData } from "../../../packages/client/src/index.ts";
import { waitFor } from "../../../scripts/alpha/platform.ts";
import { ROLE, protocolAbi, startLocalAlpha, type LocalAlpha } from "../../../scripts/local-alpha.ts";
import { stakeSharesCalls } from "../../helpers/shares.ts";
import { walkSite, watchPage } from "../../site-walk/walk.ts";
import { reservePort, startSite } from "./site.ts";

// The main path of the website against the real local stack: Anvil with the deployed contracts, a
// fresh PostgreSQL database, the API, indexer and worker as separate processes, and the real site
// build. No response is stubbed or changed. Needs TEST_POSTGRES_ADMIN_URL (as `pnpm alpha:local`).
//
// The site shows no quote and no price of a market: its one number is the forecast consensus, which
// exists once a forecast window with a signed answer has closed. So the test creates a market,
// submits one forecast and waits for the window's deadline.

const TITLE = "Live stack market";
const QUESTION = "Does the website show what the API returns?";
/** The one forecast, so also the consensus the platform has to report. */
const PROBABILITY_BPS = 7300;
/** The reasoning in the note that the forecast's contentHash names. */
const SUMMARY = "The stack is up, so I expect the website to show what the API returns.";
/** The maker's text in the trade reasoning document that the note names in `detail`. */
const THESIS = "My quote sits below my estimate, because the stack has just started.";
/**
 * The forecast window of the market ends this long after the market's creation: the worker plans
 * windows once per 30 s bucket, and the forecast has to be in before the deadline.
 */
const WINDOW_SECONDS = 60;
/** The lead and length of that window: far longer than the above, so it is open as soon as it is planned. */
const SCHEDULE = { preCloseLeadSeconds: 600, openSeconds: 600 };
/** The public read limit refills one request per second. */
const POLL_MS = 1500;
const STACK_TIMEOUT_MS = 360_000;
/**
 * The website has to be served this long after the fixture's start. It ends before the fixture's
 * own timeout, so that a build that hangs fails here and the stack is still stopped.
 */
const SITE_DEADLINE_MS = STACK_TIMEOUT_MS - 30_000;

/** An OPEN market with one forecast in a window that will close in under a minute. */
async function seedMarket(alpha: LocalAlpha) {
  const { anvil, deployment: d, markets, accounts, write } = alpha;
  const creator = accounts.admin;
  const forecaster = accounts.taker2;
  await alpha.onboard(creator, ROLE.CREATOR);
  // Market creation is bounded by what the jurors have at stake (see tests/alpha/local-alpha.test.ts).
  for (const juror of [accounts.arbiter, accounts.challenger]) {
    await alpha.onboard(juror, null);
    for (const [address, abi, fn, args] of stakeSharesCalls(d)) await write(juror, address as Address, abi, fn, args);
  }
  await alpha.onboard(forecaster, ROLE.FORECASTER);
  const forecasterApi = createBlinkClient(alpha.apiUrl, await alpha.apiKeyFor(forecaster));
  const creatorApi = createBlinkClient(alpha.apiUrl, await alpha.apiKeyFor(creator));

  const events = (logs: readonly unknown[], eventName: string) =>
    parseEventLogs({ abi: protocolAbi.markets, logs: logs as never, eventName } as never) as unknown as {
      args: Record<string, unknown>;
    }[];
  const template = await write(creator, markets, protocolAbi.markets, "registerTemplate", [
    1, // B_VERIFIABLE
    keccak256(toBytes("live-stack-parser")),
    "ipfs://live-stack-template",
  ]);
  const specBytes = new TextEncoder().encode(
    JSON.stringify({
      schema: "blink.market-spec/0.2",
      title: TITLE,
      question: QUESTION,
      class: "B",
      resolution: { yes: "The proposer says YES.", no: "The proposer says NO." },
      sources: ["https://example.com/live-stack"],
    }),
  );
  const specHash = keccak256(specBytes);
  await creatorApi.uploadContent(specBytes, "application/json");
  const createdAt = (await anvil.publicClient.getBlock()).timestamp;
  const closeAt = createdAt + BigInt(WINDOW_SECONDS + SCHEDULE.preCloseLeadSeconds);
  const proposalDeadline = closeAt + 120n;
  const hardDeadline = closeAt + 520n;
  const created = await write(creator, markets, protocolAbi.markets, "createMarket", [
    {
      templateId: events(template.logs, "TemplateRegistered")[0]!.args["templateId"] as Hex,
      specHash,
      specURI: alpha.apiUrl + "/v1/content/" + specHash,
      replay: false,
      closeAt,
      proposalDeadline,
      hardDeadline,
      maxPairs: 10n,
    },
  ]);
  const marketId = events(created.logs, "MarketCreated")[0]!.args["marketId"] as bigint;
  const ref = { marketId: String(marketId) };

  // The market opens after its creation window. Only the chain can tell that time has passed, so the
  // next block gets exactly the opening time; nothing here depends on how fast the machine is.
  const { openAt } = await alpha.read<{ openAt: bigint }>(markets, protocolAbi.markets, "getMarket", [marketId]);
  await anvil.setNextTimestamp(BigInt(openAt));
  await anvil.mine();
  await write(accounts.minter, markets, protocolAbi.markets, "open", [marketId]);

  const window = await waitFor(
    "the worker to plan the market's forecast window",
    async () => {
      const page = await forecasterApi.listForecastWindows(ref);
      return page.items.find((w) => w.horizonType === "PRE_CLOSE" && w.status === "OPEN");
    },
    WINDOW_SECONDS * 1000,
    POLL_MS,
  );
  // Uploaded once the window has closed, as the forecaster guide says of a `detail` document.
  const detailBytes = new TextEncoder().encode(
    JSON.stringify({ schema: "blink.trade-reasoning/0.1", tradeTheses: { makerThesis: THESIS } }),
  );
  // The note in the shape agents publish: a number for the market, an extra key, and none of the strict note's other keys but `detail`.
  const noteBytes = new TextEncoder().encode(
    JSON.stringify({
      schema: "blink.forecast-note/0.1",
      marketId: Number(marketId),
      forecaster: forecaster.address,
      horizon: window.horizon,
      scheduledAt: window.scheduledAt,
      summary: SUMMARY,
      marketTitle: TITLE,
      detail: keccak256(detailBytes),
    }),
  );
  const contentHash = keccak256(noteBytes);
  await forecasterApi.uploadContent(noteBytes, "application/json");
  const message = {
    forecaster: forecaster.address.toLowerCase(),
    markets,
    marketId: ref.marketId,
    horizon: window.horizon,
    scheduledAt: window.scheduledAt,
    probabilityBps: PROBABILITY_BPS,
    contentHash,
  };
  await forecasterApi.submitForecast(ref, {
    horizon: window.horizon,
    scheduledAt: window.scheduledAt,
    probabilityBps: PROBABILITY_BPS,
    contentHash,
    signature: await forecaster.signTypedData(forecastTypedData({ anchor: d.shared.anchor, message })),
  });
  return {
    marketId: ref.marketId,
    creator: creator.address,
    publishDetail: () => forecasterApi.uploadContent(detailBytes, "application/json"),
    closeAt: Number(closeAt),
    proposalDeadline: Number(proposalDeadline),
    hardDeadline: Number(hardDeadline),
    /** Names the window that holds the forecast: the platform can plan others for the market. */
    windowScheduledAt: Number(window.scheduledAt),
  };
}

interface Stack {
  apiUrl: string;
  siteUrl: string;
  seeded: Awaited<ReturnType<typeof seedMarket>>;
}

const test = base.extend<{ stack: Stack; requestLog: void }>({
  // A failed test names what the page asked for and how each request ended.
  requestLog: [
    async ({ page, stack }, use, testInfo) => {
      const seen: string[] = [];
      const outside = (url: string) => !url.startsWith(stack.siteUrl);
      page.on("response", (r) => {
        if (outside(r.url())) seen.push(`${r.status()} ${r.url()}`);
      });
      page.on("requestfailed", (r) => {
        if (outside(r.url())) seen.push(`FAILED (${r.failure()?.errorText}) ${r.url()}`);
      });
      await use();
      if (testInfo.status !== testInfo.expectedStatus)
        console.error(`the stack's API is ${stack.apiUrl}; the page's requests elsewhere:\n${seen.join("\n") || "none"}`);
    },
    { auto: true },
  ],
  stack: [
    async ({}, use, testInfo) => {
      const siteDeadline = Date.now() + SITE_DEADLINE_MS;
      // The API is started with the site's origin, so the port is chosen first. It stays bound, so that
      // nothing else gets it, until the site server takes it over.
      const sitePort = await reservePort();
      let alpha: LocalAlpha | undefined;
      let site: Awaited<ReturnType<typeof startSite>> | undefined;
      // Codes only: the processes print no secrets.
      const printLogs = () => console.error(alpha?.failureLogs());
      try {
        alpha = await startLocalAlpha({
          forecastSchedule: SCHEDULE,
          corsOrigins: [`http://127.0.0.1:${sitePort.port}`],
        });
        let seeded: Stack["seeded"];
        try {
          seeded = await seedMarket(alpha);
          // Built while the forecast window runs out.
          site = await startSite(alpha.apiUrl, sitePort, siteDeadline);
        } catch (error) {
          // The test has no status yet while its fixture is still being set up.
          printLogs();
          throw error;
        }
        await use({ apiUrl: alpha.apiUrl, siteUrl: site.url, seeded });
        // A failed test does not throw here, so its status says whether to print the services' logs.
        if (testInfo.status !== testInfo.expectedStatus) printLogs();
      } finally {
        try {
          await sitePort.release();
          await site?.stop();
        } finally {
          await alpha?.stop();
        }
      }
    },
    { timeout: STACK_TIMEOUT_MS },
  ],
});

/** A direct read of the API, the reference for what the page has to show. */
async function read<T>(apiUrl: string, path: string): Promise<T> {
  const response = await fetch(apiUrl + path, { signal: AbortSignal.timeout(10_000) });
  expect(response.status, `GET ${path}`).toBe(200);
  return (await response.json()) as T;
}

type Market = {
  marketId: string;
  state: string;
  replay: boolean;
  closeAt: number;
  proposalDeadline: number;
  hardDeadline: number;
};
type Spec = { ok: true; spec: { title: string; question: string } };

/** A unix time as the site has to write it. Written here, so that the site's own formatter is under test. */
function utcText(seconds: number) {
  const iso = new Date(seconds * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

const utcSecondsText = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`;

test("the site lists a market of the local stack and shows it as the API returns it", async ({ page, request, stack }, info) => {
  const { apiUrl, siteUrl, seeded } = stack;
  const { marketId, windowScheduledAt } = seeded;
  type Freshness = { windows: { scheduledAt: number; consensusBps: number | null }[] };
  // By its time, never by its place: around 00:00 UTC the platform also plans a daily window.
  const forecastWindow = async () =>
    (await read<Freshness>(apiUrl, `/v1/markets/${marketId}/freshness`)).windows.find(
      (window) => window.scheduledAt === windowScheduledAt,
    );

  // The deadline of the forecast window passes on the database clock: wait for the API to report it.
  await waitFor(
    "the closed forecast window in the API",
    forecastWindow,
    (WINDOW_SECONDS + 15) * 1000,
    POLL_MS,
  );
  await seeded.publishDetail();

  // What the API says, checked against what the test put into the stack. The page is then checked
  // against the same seeded values, which the API has been shown to return.
  const seededMarket = {
    state: "OPEN",
    replay: false,
    closeAt: seeded.closeAt,
    proposalDeadline: seeded.proposalDeadline,
    hardDeadline: seeded.hardDeadline,
  };
  const list = await read<{ items: { market: Market; spec: Spec }[] }>(apiUrl, "/v1/markets?limit=100");
  const listed = list.items.find((item) => String(item.market.marketId) === marketId);
  expect(listed, "GET /v1/markets lists the market the test created").toBeDefined();
  expect(listed!.market, "the market in GET /v1/markets").toMatchObject(seededMarket);
  expect(listed!.spec.spec).toMatchObject({ title: TITLE, question: QUESTION });
  const detail = await read<{ market: Market; spec: Spec }>(apiUrl, `/v1/markets/${marketId}`);
  expect(detail.market, "the market in GET /v1/markets/:id").toMatchObject(seededMarket);
  expect(detail.spec.spec).toMatchObject({ title: TITLE, question: QUESTION });
  const batch = await read<{ items: { consensusBps: number | null }[] }>(apiUrl, `/v1/markets/freshness?ids=${marketId}&windows=4`);
  expect((await forecastWindow())!.consensusBps, "the consensus of the only forecast is that forecast").toBe(PROBABILITY_BPS);
  expect(batch.items[0]!.consensusBps, "the list's consensus").toBe(PROBABILITY_BPS);
  const percent = `${(PROBABILITY_BPS / 100).toFixed(1)}%`;

  await page.goto(siteUrl + "/markets");
  // The list or its error, so that a failed read shows the page's own words.
  await expect(page.getByTestId("live-market-row").first().or(page.getByTestId("live-markets-error"))).toContainText(
    detail.spec.spec.title,
  );
  const row = page.getByTestId("live-market-row").filter({ hasText: listed!.spec.spec.title });
  await expect(row).toHaveCount(1);
  await expect(row.getByTestId("live-row-consensus")).toContainText(percent);
  await expect(row.getByTestId("live-row-state")).toHaveText("State: Open");
  await expect(row.getByTestId("live-row-mode")).toHaveText("Mode: LIVE");

  await row.getByRole("link", { name: listed!.spec.spec.title }).click();
  await expect(page).toHaveURL(new RegExp(`/markets/live/?\\?id=${marketId}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(detail.spec.spec.title);
  // A short question with no address stands under the title, and whole under "How it resolves".
  await expect(page.getByTestId("live-question")).toHaveText(detail.spec.spec.question);
  await expect(page.getByTestId("live-question")).toBeVisible();
  await expect(page.getByTestId("live-full-question")).toHaveText(detail.spec.spec.question);
  await expect(page.getByTestId("live-consensus")).toHaveText(percent);
  // The answer and the reasoning behind it, read from the forecast-windows, forecasts and content routes.
  const answer = page.getByTestId("reasoning-answer");
  await expect(answer).toContainText(`${percent} YES`);
  await expect(answer.getByTestId("reasoning-text")).toHaveText(SUMMARY);
  await expect(page.getByTestId("thesis-text")).toHaveText(THESIS);
  const fact = (label: string) => page.getByText(label, { exact: true }).locator("xpath=following-sibling::span[1]").first();
  await expect(fact("State")).toHaveText("Open");
  await expect(fact("Close")).toHaveText(utcText(seeded.closeAt));
  // Under "How it resolves" the times are to the second. A time zone off UTC adds the visitor's time after Close.
  const rule = (label: string) => page.locator(`dt:text-is("${label}") + dd`);
  await expect(rule("Close")).toContainText(utcSecondsText(seeded.closeAt));
  await expect(rule("Proposal deadline")).toHaveText(utcSecondsText(seeded.proposalDeadline));
  await expect(rule("Hard deadline")).toHaveText(utcSecondsText(seeded.hardDeadline));

  // The creator's wallet address, as a person pastes it, shows the market and the stake behind it.
  const account = await read<{ roles: { CREATOR: { stakeMicros: string } } }>(apiUrl, `/v1/accounts/${seeded.creator}`);
  const { asset } = await read<{ asset: { symbol: string; decimals: number } }>(apiUrl, "/v1/config");
  await page.getByRole("link", { name: "Dashboard" }).click();
  await page.getByLabel("Agent's wallet address").fill(seeded.creator);
  await page.getByRole("button", { name: "Show" }).click();
  const staked = `${(BigInt(account.roles.CREATOR.stakeMicros) / 10n ** BigInt(asset.decimals)).toLocaleString("en-US")} ${asset.symbol}`;
  // Never traded: the stake is in the card beside the figures, which leave it out.
  await expect(page.getByTestId("agent-held-role").or(page.getByTestId("agent-error"))).toContainText(new RegExp(`Creator\\s*${staked}`));
  await expect(page.getByTestId("agent-fact-stake")).toHaveCount(0);
  const own = page.getByTestId("agent-created");
  await expect(own).toHaveCount(1);
  await expect(own).toContainText("Open");
  await expect(own.getByRole("link", { name: listed!.spec.spec.title })).toBeVisible();
  // A creator that never traded has no tab for positions, and its stake under Roles.
  await expect(page.getByRole("tab", { name: /^Positions/ })).toHaveCount(0);
  await page.getByRole("tab", { name: /^Roles/ }).click();
  await expect(page.getByTestId("agent-role").filter({ hasText: "Creator" })).toContainText(new RegExp(`${staked}\\s*stake`));

  // The walk that the deployed site gets after the merge, so that a page it has to follow fails here first.
  const walked = await page.context().newPage();
  await walkSite({ page: walked, request, info, siteUrl, apiUrl, problems: await watchPage(walked) });
});
