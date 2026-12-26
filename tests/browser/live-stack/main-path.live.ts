import { expect, test as base } from "@playwright/test";
import { erc20Abi, keccak256, parseEventLogs, toBytes, type Abi, type Hex } from "viem";
import { formatUnixUtc } from "../../../apps/web/content/market-view.ts";
import { NO_CONTENT_HASH, createBlinkClient, forecastTypedData } from "../../../packages/client/src/index.ts";
import { waitFor } from "../../../scripts/alpha/platform.ts";
import { ROLE, protocolAbi, startLocalAlpha, type LocalAlpha } from "../../../scripts/local-alpha.ts";
import { freePort, startSite } from "./site.ts";

// The main path of the website against the real local stack: Anvil with the deployed contracts, a
// fresh PostgreSQL database, the API, indexer and worker as separate processes, and the real site
// build. No response is stubbed or intercepted. Needs TEST_POSTGRES_ADMIN_URL (as `pnpm alpha:local`).
//
// The site shows no quote and no price of a market: its one number is the forecast consensus, which
// exists once a forecast window with a signed answer has closed. So the test creates a market,
// submits one forecast and waits for the window's deadline.

const TITLE = "Live stack market";
const QUESTION = "Does the website show what the API returns?";
/** The one forecast, so also the consensus the platform has to report. */
const PROBABILITY_BPS = 7300;
/**
 * The forecast window of the market ends this long after the market's creation: the worker plans
 * windows once per 30 s bucket, and the forecast has to be in before the deadline.
 */
const WINDOW_SECONDS = 60;
/** The lead and length of that window: far longer than the above, so it is open as soon as it is planned. */
const SCHEDULE = { preCloseLeadSeconds: 600, openSeconds: 600 };
/** The public read limit refills one request per second. */
const POLL_MS = 1500;

/** An OPEN market with one forecast in a window that will close in under a minute. */
async function seedMarket(alpha: LocalAlpha) {
  const { anvil, deployment: d, markets, accounts, write } = alpha;
  const creator = accounts.admin;
  const forecaster = accounts.taker2;
  await alpha.onboard(creator, ROLE.CREATOR);
  // Market creation is bounded by what the jurors have at stake (see tests/alpha/local-alpha.test.ts).
  const stake = 1000n * 10n ** 18n;
  for (const juror of [accounts.arbiter, accounts.challenger]) {
    await alpha.onboard(juror, null);
    await write(juror, d.shared.token, erc20Abi as Abi, "approve", [d.generation.jurors, stake]);
    await write(juror, d.generation.jurors, protocolAbi.jurors, "stake", [stake]);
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
  const created = await write(creator, markets, protocolAbi.markets, "createMarket", [
    {
      templateId: events(template.logs, "TemplateRegistered")[0]!.args["templateId"] as Hex,
      specHash,
      specURI: alpha.apiUrl + "/v1/content/" + specHash,
      replay: false,
      closeAt,
      proposalDeadline: closeAt + 120n,
      hardDeadline: closeAt + 520n,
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
  const message = {
    forecaster: forecaster.address.toLowerCase(),
    markets,
    marketId: ref.marketId,
    horizon: window.horizon,
    scheduledAt: window.scheduledAt,
    probabilityBps: PROBABILITY_BPS,
    contentHash: NO_CONTENT_HASH,
  };
  await forecasterApi.submitForecast(ref, {
    horizon: window.horizon,
    scheduledAt: window.scheduledAt,
    probabilityBps: PROBABILITY_BPS,
    contentHash: NO_CONTENT_HASH,
    signature: await forecaster.signTypedData(forecastTypedData({ anchor: d.shared.anchor, message })),
  });
  return ref.marketId;
}

interface Stack {
  apiUrl: string;
  siteUrl: string;
  marketId: string;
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
      const sitePort = await freePort();
      const alpha = await startLocalAlpha({
        forecastSchedule: SCHEDULE,
        corsOrigins: [`http://127.0.0.1:${sitePort}`],
      });
      let site: Awaited<ReturnType<typeof startSite>> | undefined;
      try {
        const marketId = await seedMarket(alpha);
        // Built while the forecast window runs out.
        site = await startSite(alpha.apiUrl, sitePort);
        await use({ apiUrl: alpha.apiUrl, siteUrl: site.url, marketId });
      } finally {
        // A failed test does not throw here, so its status says whether to print the services' logs.
        // Codes only: the processes print no secrets.
        if (testInfo.status !== testInfo.expectedStatus) console.error(alpha.failureLogs());
        try {
          await site?.stop();
        } finally {
          await alpha.stop();
        }
      }
    },
    { timeout: 360_000 },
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

test("the site lists a market of the local stack and shows it as the API returns it", async ({ page, stack }) => {
  const { apiUrl, siteUrl, marketId } = stack;

  // The deadline of the forecast window passes on the database clock: wait for the API to report it.
  await waitFor(
    "the consensus of the closed forecast window in the API",
    async () => (await read<{ windows: unknown[] }>(apiUrl, `/v1/markets/${marketId}/freshness`)).windows.length > 0,
    (WINDOW_SECONDS + 15) * 1000,
    POLL_MS,
  );

  // What the API says, checked against what the test put into the stack.
  const list = await read<{ items: { market: Market; spec: Spec }[] }>(apiUrl, "/v1/markets?limit=100");
  const listed = list.items.find((item) => String(item.market.marketId) === marketId);
  expect(listed, "GET /v1/markets lists the market the test created").toBeDefined();
  const detail = await read<{ market: Market; spec: Spec }>(apiUrl, `/v1/markets/${marketId}`);
  expect(detail.spec.spec).toMatchObject({ title: TITLE, question: QUESTION });
  expect(detail.market.state).toBe("OPEN");
  const freshness = await read<{ windows: { consensusBps: number | null }[] }>(apiUrl, `/v1/markets/${marketId}/freshness`);
  const batch = await read<{ items: { consensusBps: number | null }[] }>(apiUrl, `/v1/markets/freshness?ids=${marketId}&windows=4`);
  const bps = freshness.windows.at(-1)!.consensusBps;
  expect(bps, "the consensus of the only forecast is that forecast").toBe(PROBABILITY_BPS);
  expect(batch.items[0]!.consensusBps, "the list's consensus").toBe(bps);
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
  await expect(row.getByTestId("live-row-mode")).toHaveText(`Mode: ${listed!.market.replay ? "REPLAY" : "LIVE"}`);

  await row.getByRole("link", { name: listed!.spec.spec.title }).click();
  await expect(page).toHaveURL(new RegExp(`/markets/live/?\\?id=${marketId}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(detail.spec.spec.title);
  await expect(page.getByText(detail.spec.spec.question)).toBeVisible();
  await expect(page.getByTestId("live-consensus")).toHaveText(percent);
  const fact = (label: string) => page.getByText(label, { exact: true }).locator("xpath=following-sibling::span[1]").first();
  await expect(fact("State")).toHaveText("Open");
  await expect(fact("Close")).toHaveText(formatUnixUtc(detail.market.closeAt)!);
  await expect(fact("Proposal deadline")).toHaveText(formatUnixUtc(detail.market.proposalDeadline)!);
  await expect(fact("Hard deadline")).toHaveText(formatUnixUtc(detail.market.hardDeadline)!);
});
