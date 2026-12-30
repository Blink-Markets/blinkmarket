import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import {
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseEventLogs,
  toBytes,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type LocalAccount,
} from "viem";
import { verifyProof, merkleRoot } from "../../packages/domain/src/forecast-merkle.ts";
import {
  BlinkApiError,
  NO_CONTENT_HASH,
  collateralOf,
  createBlinkClient,
  forecastDigest,
  forecastLeaf,
  forecastTypedData,
  minTakerFeeOf,
  verifySignedQuote,
} from "../../packages/client/src/index.ts";
import { assertNoRoleKeys } from "../../packages/runtime/src/index.ts";
import { quoteTypes, type QuoteFields } from "../../packages/schemas/src/index.ts";
import { rebuildChainProjection } from "../../packages/application/src/chain-indexer.ts";
import { postgresProtocolIndexStore } from "../../packages/adapters/src/protocol-index-store.ts";
import {
  ROLE,
  protocolAbi,
  startLocalAlpha,
  waitFor,
  type LocalAlpha,
  type PlatformName,
} from "../../scripts/local-alpha.ts";
import { contractWalletArtifacts } from "../helpers/contract-wallet.ts";
// The interruption and reaper tests: they register themselves and run before the lifecycle.
import "../helpers/alpha-platform-interrupts.ts";

/**
 * P2 spec 2.1.3 / Task 11: the infrastructure alone (the real API, indexer and worker as separate
 * processes with explicit key-free environments, a real PostgreSQL and Anvil) serves a full normal
 * market lifecycle for independent actors that reach it only through the public API, `@blink/client`
 * and the contracts. `pnpm alpha:local` runs this file.
 *
 * Time. The chain clock jumps forward three times, to the market's `openAt`, its `closeAt` and the
 * challenge end (`jumpChainTo`), instead of waiting those periods out. After each jump the scenario
 * waits until the API's index holds the jumped block, because the index counts as stale, and writes
 * are refused, while it is more than 30 s of chain time behind the head. The jumps add up: the chain
 * stays ahead of the wall clock by the time they skipped.
 *
 * The database clock is never shifted, because the API and the worker refuse a shifted business
 * clock. Forecast windows open and close on it, so this file plans them with a schedule of its own
 * (`FORECAST_SCHEDULE`): the window opens as soon as the worker plans it and its deadline is waited
 * out in real time, and its guards read the database clock. Everything else that is timed (the
 * market, the quotes, the proposal) is guarded on the chain clock.
 */
const adminUrl = process.env.TEST_POSTGRES_ADMIN_URL;
const skip = adminUrl
  ? false
  : "TEST_POSTGRES_ADMIN_URL is not set: the local alpha needs a dedicated PostgreSQL with CREATEDB and CREATEROLE";
if (skip) console.error("local-alpha test skipped: " + skip);

// 100 vault shares.
const MAKER_DEPOSIT = 100n * 10n ** 18n;
/**
 * The deadline budget, in seconds. Every deadline-bound step is guarded by `requireRemaining` right
 * before it runs, and the market's lifetime after opening is the explicit sum of these budgets, so a
 * runner too slow for the scenario fails with the step name instead of racing a deadline.
 */
/** The worker plans windows per 30 s bucket and the index follows the chain: a window shows up within this. */
const WINDOW_PLAN_SECONDS = 45n;
const FORECAST_SUBMIT_SECONDS = 10n; // one signed forecast, request included
const ROOT_CHECK_SECONDS = 5n; // the sealed-root read must happen before the window closes
const FORECAST_BUDGET_SECONDS = 2n * FORECAST_SUBMIT_SECONDS + ROOT_CHECK_SECONDS;
const RFQ_FLOW_SECONDS = 35n; // create an RFQ, two quotes, verify, approve and fill
const RFQ_APPROVE_SECONDS = 15n; // approval and fill must still fit in the quote's life and the market's
const RFQ_FILL_SECONDS = 8n; // the fill transaction alone
const QUOTE_TTL_SECONDS = 50n;
const FLOW_SLACK_SECONDS = 20n; // fill tracking and read-model waits between the two RFQs
const PROPOSE_SECONDS = 30n;
const MIN_OPEN_SECONDS = WINDOW_PLAN_SECONDS + FORECAST_BUDGET_SECONDS + 2n * RFQ_FLOW_SECONDS;
/** Market lifetime after it opens. */
const OPEN_FOR_SECONDS = MIN_OPEN_SECONDS + FLOW_SLACK_SECONDS;
/** From creation to `openAt`: the class window (60 s) plus the first-use extra window (30 s). */
const CREATION_SECONDS = 90n;
/** Real time for the creation, linking and opening steps, before the market is OPEN and the worker plans it. */
const MARKET_SETUP_SECONDS = 10n;
/** A number of its own, not derived from the budgets, so that the assertion below can fail. */
const FORECAST_LEAD = 170n;
/** As long as the lead, so the window is open already when the worker plans it. */
const FORECAST_SCHEDULE = { preCloseLeadSeconds: Number(FORECAST_LEAD), openSeconds: Number(FORECAST_LEAD) };
// The forecasts must fit between the market's creation and the window's deadline: the chain jumps to
// `openAt`, so on the database clock the market opens right after it is created.
assert.ok(
  CREATION_SECONDS + OPEN_FOR_SECONDS - FORECAST_LEAD >=
    MARKET_SETUP_SECONDS + WINDOW_PLAN_SECONDS + FORECAST_BUDGET_SECONDS,
  "the forecast window closes too soon after the market is created",
);
assert.ok(QUOTE_TTL_SECONDS > RFQ_FLOW_SECONDS);

/** The business clock in whole seconds, rounded up so that a guard never overstates what is left. */
async function databaseNow(alpha: LocalAlpha) {
  const { rows } = await alpha.indexerPool.query<{ now: string }>("SELECT ceil(extract(epoch FROM blink.now()))::text AS now");
  return BigInt(rows[0]!.now);
}

/**
 * Fails with the step, the seconds left and the budget when `deadline` is too close on the clock that
 * enforces it: the chain clock, or the database clock for a forecast window.
 */
async function requireRemaining(
  alpha: LocalAlpha,
  step: string,
  deadline: bigint,
  budget: bigint,
  now = () => alpha.chainNow(),
) {
  const remaining = deadline - (await now());
  assert.ok(
    remaining >= budget,
    `${step}: ${remaining} s left before its deadline, the step needs ${budget} s (the runner is too slow for this scenario)`,
  );
}
const POLL_MS = 1500; // the public read limit refills one request per second
const wait = <T>(what: string, read: () => Promise<T | null | undefined | false>, timeoutMs = 120_000) =>
  waitFor(what, read, timeoutMs, POLL_MS);

const quoteStruct = (q: QuoteFields) => ({
  marketId: BigInt(q.marketId),
  specHash: q.specHash as Hex,
  maker: q.maker as Hex,
  taker: q.taker as Hex,
  side: Number(q.side),
  quantity: BigInt(q.quantity),
  priceBps: Number(q.priceBps),
  validAfter: BigInt(q.validAfter),
  expiresAt: BigInt(q.expiresAt),
  nonce: BigInt(q.nonce),
  epoch: BigInt(q.epoch),
});

async function deployWallet(alpha: LocalAlpha, owner: LocalAccount) {
  const { wallet } = contractWalletArtifacts();
  const receipt = await alpha.anvil.publicClient.waitForTransactionReceipt({
    hash: await alpha.anvil
      .wallet(owner)
      .deployContract({ abi: wallet.abi, bytecode: wallet.bytecode, args: [owner.address] }),
  });
  assert.equal(receipt.status, "success");
  return receipt.contractAddress as Address;
}

test("a platform starts while another process holds the worker's default port", { timeout: 180_000 }, async () => {
  assert.ok(adminUrl, "TEST_POSTGRES_ADMIN_URL_REQUIRED");
  const holder = createServer();
  // Taken already, by whoever: just as good.
  const held = once(holder, "listening").catch((error: NodeJS.ErrnoException) => assert.equal(error.code, "EADDRINUSE"));
  holder.listen(3002, "127.0.0.1");
  await held;
  try {
    const alpha = await startLocalAlpha({ adminUrl });
    try {
      assert.notEqual(new URL(alpha.workerUrl).port, "3002");
      assert.equal((await fetch(alpha.workerUrl + "/health/ready")).status, 200);
    } finally {
      await alpha.stop();
    }
  } finally {
    holder.close();
  }
});

test(
  "infrastructure alone serves a normal market lifecycle for independent actors",
  { skip, timeout: 900_000 },
  async () => {
    const started = Date.now();
    // One account beyond the ten named ones holds the second juror stake (see the stake below).
    const alpha = await startLocalAlpha({
      adminUrl: adminUrl!,
      accountCount: 11,
      forecastSchedule: FORECAST_SCHEDULE,
    });
    let failure: unknown;
    try {
      await scenario(alpha);
      console.log("local alpha: lifecycle finished in " + Math.round((Date.now() - started) / 1000) + " s");
    } catch (error) {
      // Codes only: the processes print no secrets.
      console.error(alpha.failureLogs());
      failure = error;
    }
    // Every cleanup step runs; a cleanup failure never hides the scenario's own failure.
    try {
      await alpha.stop();
    } catch (cleanupError) {
      if (failure === undefined) throw cleanupError;
      console.error(String(cleanupError));
    }
    if (failure !== undefined) throw failure;
  },
);

async function scenario(alpha: LocalAlpha) {
  const { anvil, deployment: d, markets, accounts, write, read } = alpha;
  const mread = <T = any>(fn: string, args: readonly unknown[] = []) =>
    read<T>(markets, protocolAbi.markets, fn, args);
  const anonymous = createBlinkClient(alpha.apiUrl);
  const as = (apiKey: string) => createBlinkClient(alpha.apiUrl, apiKey);
  const events = (receipt: { logs: readonly any[] }, abi: Abi, eventName: string) =>
    parseEventLogs({ abi, logs: receipt.logs as never, eventName } as never) as unknown as {
      args: Record<string, any>;
    }[];

  // The actors: distinct Anvil accounts, none of them the deployer or the treasury.
  const creator = accounts.admin;
  const makerEoa = accounts.maker;
  const proposer = accounts.proposer;
  const walletOwner = accounts.challenger;
  const juror = accounts.arbiter;
  const secondJuror = anvil.account(10);
  const keeper = accounts.minter; // opens, finalizes, distributes and anchors: all permissionless
  const taker = accounts.taker;
  const forecasterA = accounts.taker2;
  const forecasterB = taker; // the taker also forecasts, with a second role

  /** Moves the chain clock to `seconds` and returns once the index holds a block of that time. */
  const jumpChainTo = async (seconds: bigint) => {
    // Anvil refuses a timestamp behind its head, and a heartbeat block can pass one that is near.
    if ((await alpha.chainNow()) < seconds - 2n) {
      await anvil.setNextTimestamp(seconds);
      await anvil.mine();
    }
    await alpha.waitForChainTime(seconds);
    const { number } = await anvil.publicClient.getBlock();
    await wait(`the index at block ${number} after a chain jump`, async () => {
      const { index } = await anonymous.getDeployment();
      return !index.stale && BigInt(index.indexedBlock) >= number;
    });
  };

  // --- Identity and roles (faucet claim, registration, role stakes) -------------------------------
  assert.equal((await anonymous.getConfig()).chainId, 84532);
  assert.deepEqual((await anonymous.getDeployment()).deployment.generation, d.generation);
  await alpha.onboard(creator, ROLE.CREATOR);
  // Market creation is bounded by what the jurors have at stake: the stake that carries a level-0 round costs a tenth
  // of its value, so the market of 100 pairs needs 2,000 tokens, two faucet grants.
  const stake = 1000n * 10n ** 18n;
  for (const staker of [juror, secondJuror]) {
    await alpha.onboard(staker, null);
    await write(staker, d.shared.token, erc20Abi as Abi, "approve", [d.generation.jurors, stake]);
    await write(staker, d.generation.jurors, protocolAbi.jurors, "stake", [stake]);
  }

  // --- A human suggestion, claimed by the creator and linked by suggestionId ----------------------
  const { id: suggestionId } = await anonymous.submitSuggestion({
    text: "Will the local alpha market resolve YES within the hour?",
    sourceUrls: ["https://example.com/local-alpha"],
  });
  assert.equal((await anonymous.getSuggestion(suggestionId)).status, "OPEN");
  const creatorApi = as(await alpha.apiKeyFor(creator));
  assert.equal((await creatorApi.claimSuggestion(suggestionId)).status, "CLAIMED");

  // --- The other actors join before the market exists: their delays then cannot eat the market's deadlines --------------------------------------------
  await alpha.onboard(taker, ROLE.TAKER);
  await alpha.joinRole(taker, ROLE.FORECASTER);
  await alpha.onboard(makerEoa, ROLE.MAKER);
  await write(makerEoa, markets, protocolAbi.markets, "depositMaker", [MAKER_DEPOSIT]);
  await alpha.onboard(forecasterA, ROLE.FORECASTER);
  await alpha.onboard(proposer, ROLE.PROPOSER);
  // The second maker is a contract wallet (ERC-1271), owned by walletOwner and acting through execute.
  const walletMaker = await deployWallet(alpha, walletOwner);
  const walletAbi = contractWalletArtifacts().wallet.abi;
  for (const [address, abi, fn, args] of [
    ...alpha.onboardingCalls(ROLE.MAKER, walletMaker),
    [markets, protocolAbi.markets, "depositMaker", [MAKER_DEPOSIT]] as [string, Abi, string, readonly unknown[]],
  ])
    await write(walletOwner, walletMaker, walletAbi, "execute", [
      address,
      0n,
      encodeFunctionData({ abi, functionName: fn, args } as never),
    ]);
  const key = {
    taker: await alpha.apiKeyFor(taker),
    maker: await alpha.apiKeyFor(makerEoa),
    // The wallet joined through `execute`, which `onboard` did not see.
    wallet: await alpha.apiKeyFor(walletOwner, walletMaker, [ROLE.MAKER]),
    forecasterA: await alpha.apiKeyFor(forecasterA),
  };
  // `apiKeyFor` returned only once the index showed this role.
  const account = await anonymous.getAccount({ address: walletMaker });
  assert.equal(account.roles.MAKER?.hasRole, true);
  assert.equal(account.registered, true);

  // --- Template, content upload and market creation -----------------------------------------------
  const templateReceipt = await write(creator, markets, protocolAbi.markets, "registerTemplate", [
    1, // B_VERIFIABLE
    keccak256(toBytes("local-alpha-parser")),
    "ipfs://local-alpha-template",
  ]);
  const templateId = events(templateReceipt, protocolAbi.markets, "TemplateRegistered")[0]!.args.templateId as Hex;
  const specBytes = new TextEncoder().encode(
    JSON.stringify({
      schema: "blink.market-spec/0.2",
      title: "Local alpha market",
      question: "Does the local alpha scenario finish with YES?",
      class: "B",
      resolution: { yes: "The proposer says YES.", no: "The proposer says NO." },
      sources: ["https://example.com/local-alpha"],
      suggestionId,
    }),
  );
  const specHash = keccak256(specBytes);
  const uploaded = await creatorApi.uploadContent(specBytes, "application/json");
  assert.equal(uploaded.hash, specHash);
  const createdAt = (await anvil.publicClient.getBlock()).timestamp;
  // Every actor is onboarded already, so the market's whole lifetime is spent on the steps that need it.
  const closeAt = createdAt + CREATION_SECONDS + OPEN_FOR_SECONDS;
  const proposalDeadline = closeAt + 120n;
  const created = await write(creator, markets, protocolAbi.markets, "createMarket", [
    {
      templateId,
      specHash,
      specURI: alpha.apiUrl + "/v1/content/" + specHash,
      replay: false,
      closeAt,
      proposalDeadline,
      hardDeadline: proposalDeadline + 400n,
      maxPairs: 10n,
    },
  ]);
  const marketId = events(created, protocolAbi.markets, "MarketCreated")[0]!.args.marketId as bigint;
  const ref = { marketId: String(marketId) };
  const onChain = await mread("getMarket", [marketId]);
  const openAt = BigInt(onChain.openAt);
  assert.equal(BigInt(onChain.closeAt), closeAt);
  // The creation transaction lands a little after the block read above; the slack covers that delay.
  assert.ok(
    closeAt - openAt >= MIN_OPEN_SECONDS,
    `the market is open for ${closeAt - openAt} s, the scenario needs ${MIN_OPEN_SECONDS} s`,
  );

  // The suggestion shows MARKET_CREATED as soon as the index has the linked market.
  const linked = await wait("suggestion MARKET_CREATED", async () => {
    const found = await anonymous.getSuggestion(suggestionId);
    return found.status === "MARKET_CREATED" ? found : null;
  });
  assert.deepEqual(linked.specHashes, [specHash]);
  assert.equal((await anonymous.getMarket(ref)).market.state, "PENDING");
  assert.deepEqual(await anonymous.getMarketSpec(ref, specHash).then((s) => s.suggestionId), suggestionId);

  // --- Open ----------------------------------------------------------------------------------------
  await jumpChainTo(openAt);
  await write(keeper, markets, protocolAbi.markets, "open", [marketId]);
  await wait("market OPEN", async () => (await anonymous.getMarket(ref)).market.state === "OPEN");

  // --- Signed forecasts in the PRE_CLOSE window --------------------------------------------------
  const window = await wait("PRE_CLOSE window open", async () => {
    const page = await anonymous.listForecastWindows(ref);
    return page.items.find((w) => w.horizonType === "PRE_CLOSE" && w.status === "OPEN") ?? null;
  }, 60_000);
  assert.equal(BigInt(window.deadline), closeAt - FORECAST_LEAD);
  const windowDeadline = BigInt(window.deadline);
  const onDatabaseClock = () => databaseNow(alpha);
  await requireRemaining(alpha, "forecast window found", windowDeadline, FORECAST_BUDGET_SECONDS, onDatabaseClock);
  const answers: { digest: Hex; leaf: Hex }[] = [];
  for (const [signer, apiKey, probabilityBps] of [
    [forecasterA, key.forecasterA, 7200],
    [forecasterB, key.taker, 6400],
  ] as const) {
    await requireRemaining(
      alpha,
      `forecast submission by ${signer.address}`,
      windowDeadline,
      FORECAST_SUBMIT_SECONDS + ROOT_CHECK_SECONDS,
      onDatabaseClock,
    );
    const message = {
      forecaster: signer.address.toLowerCase(),
      markets,
      marketId: ref.marketId,
      horizon: window.horizon,
      scheduledAt: window.scheduledAt,
      probabilityBps,
      contentHash: NO_CONTENT_HASH,
    };
    const signature = await signer.signTypedData(forecastTypedData({ anchor: d.shared.anchor, message }));
    const receipt = await as(apiKey).submitForecast(ref, {
      horizon: window.horizon,
      scheduledAt: window.scheduledAt,
      probabilityBps,
      contentHash: NO_CONTENT_HASH,
      signature,
    });
    const digest = forecastDigest({ anchor: d.shared.anchor, message });
    assert.deepEqual(receipt, { digest, leaf: forecastLeaf(digest) });
    answers.push(receipt as { digest: Hex; leaf: Hex });
  }
  // Sealed until the deadline: an outsider sees no root and no leaves.
  await requireRemaining(alpha, "sealed-root check", windowDeadline, ROOT_CHECK_SECONDS, onDatabaseClock);
  assert.equal((await anonymous.getForecastWindow({ windowId: window.windowId })).root, null);

  // --- RFQ with two makers: one EOA and one contract wallet, the taker fills the best --------------
  let nonce = BigInt(Date.now()) * 1000n;
  const quoteFrom = async (maker: Address, quantity: string, priceBps: string): Promise<QuoteFields> => {
    const now = await alpha.chainNow();
    return {
      marketId: ref.marketId,
      specHash,
      maker: maker.toLowerCase(),
      taker: taker.address.toLowerCase(),
      side: "0",
      quantity,
      priceBps,
      validAfter: String(now),
      expiresAt: String(now + QUOTE_TTL_SECONDS),
      nonce: String(nonce++),
      epoch: String(await mread("makerEpoch", [maker])),
    };
  };
  const sign = (signer: LocalAccount, quote: QuoteFields) =>
    signer.signTypedData({
      domain: { name: "Blink RFQ", version: "0.2", chainId: 84532, verifyingContract: markets },
      types: quoteTypes,
      primaryType: "Quote",
      message: quoteStruct(quote),
    });
  const takerApi = as(key.taker);
  const trusted = (await takerApi.getDeployment()).deployment;
  /** The taker's side of a fill: check the quote itself, approve what it can cost, fill on chain. */
  const fill = async (label: string, quantity: string, best: { quote: QuoteFields; signature: string }) => {
    const expiresAt = BigInt(best.quote.expiresAt);
    const verified = await verifySignedQuote(best.quote, best.signature as Hex, {
      publicClient: anvil.publicClient,
      deployment: trusted,
      unit: collateralOf(trusted).unit,
      market: (await takerApi.getMarket(ref)).market,
      rfq: { marketId: ref.marketId, side: "YES", quantity, taker: taker.address },
      now: await alpha.chainNow(),
      feeBps: trusted.params.feeBps,
      minTakerFee: minTakerFeeOf(trusted.params),
    });
    await requireRemaining(alpha, `${label} approval: quote expiry`, expiresAt, RFQ_APPROVE_SECONDS);
    await requireRemaining(alpha, `${label} approval: market close`, closeAt, RFQ_APPROVE_SECONDS);
    await write(taker, collateralOf(d).address, erc20Abi as Abi, "approve", [markets, verified.maxCost]);
    await requireRemaining(alpha, `${label} fill: quote expiry`, expiresAt, RFQ_FILL_SECONDS);
    await requireRemaining(alpha, `${label} fill: market close`, closeAt, RFQ_FILL_SECONDS);
    const receipt = await write(taker, markets, protocolAbi.markets, "fillQuote", [
      quoteStruct(best.quote),
      best.signature,
    ]);
    const filled = events(receipt, protocolAbi.markets, "QuoteFilled")[0]!.args;
    assert.equal(filled.digest, verified.digest);
    return { receipt, verified };
  };

  await requireRemaining(alpha, "first RFQ creation", closeAt, RFQ_FLOW_SECONDS);
  const rfq = await takerApi.createRfq({ marketId: ref.marketId, side: "YES", quantity: "5" });
  const eoaQuote = await quoteFrom(makerEoa.address, "5", "4500");
  const walletQuote = await quoteFrom(walletMaker, "5", "4000");
  const eoaPosted = await as(key.maker).postQuote(rfq.rfqId, { quote: eoaQuote, signature: await sign(makerEoa, eoaQuote) });
  const walletPosted = await as(key.wallet).postQuote(rfq.rfqId, {
    quote: walletQuote,
    signature: await sign(walletOwner, walletQuote),
  });
  assert.deepEqual((await as(key.maker).listRfqs()).items.map((r) => r.rfqId), [rfq.rfqId]);
  const quotes = (await takerApi.listQuotes(rfq.rfqId)).items;
  assert.deepEqual(quotes.map((q) => q.quote.priceBps), ["4000", "4500"]);
  const first = await fill("first fill", "5", quotes[0]!);
  assert.equal(first.verified.digest, walletPosted.digest);
  assert.notEqual(first.verified.digest, eoaPosted.digest);
  // The platform follows the fill through the transaction hash the taker registered.
  const tracked = await takerApi.trackTransaction({ txHash: first.receipt.transactionHash });
  const tracking = await wait("fill transaction tracked", async () => {
    const found = await takerApi.getTransaction({ deploymentId: d.deploymentId, txHash: first.receipt.transactionHash });
    return ["INCLUDED", "FINALIZED"].includes(found.status) ? found : null;
  });
  assert.ok(tracked.trackingId);
  assert.equal(tracking.rejectReason, null);
  // A second RFQ filled from the EOA maker, so both signature paths settle on chain.
  await requireRemaining(alpha, "second RFQ creation", closeAt, RFQ_FLOW_SECONDS);
  const rfq2 = await takerApi.createRfq({ marketId: ref.marketId, side: "YES", quantity: "3" });
  const eoaQuote2 = await quoteFrom(makerEoa.address, "3", "5000");
  await as(key.maker).postQuote(rfq2.rfqId, { quote: eoaQuote2, signature: await sign(makerEoa, eoaQuote2) });
  await fill("second fill", "3", (await takerApi.listQuotes(rfq2.rfqId)).items[0]!);
  await wait("maker stats show both fills", async () => {
    const wallet = await anonymous.getMakerStats(walletMaker);
    const eoa = await anonymous.getMakerStats(makerEoa.address);
    return wallet.quotesFilled === 1 && eoa.quotesFilled === 1 ? { wallet, eoa } : null;
  });
  const position = await wait("taker position", async () => {
    const page = await anonymous.getPositions({ address: taker.address });
    const found = page.items.find((p) => p.marketId === ref.marketId);
    return found?.yesShares === "8" ? found : null;
  });
  assert.equal(position.marketState, "OPEN");

  // --- The worker stores the window root; a participant anchors it from its own wallet ------------
  const closed = await wait(
    "window root",
    async () => {
      const found = await anonymous.getForecastWindow({ windowId: window.windowId });
      return found.root ? found : null;
    },
    180_000,
  );
  assert.equal(closed.anchor, null);
  assert.deepEqual([...closed.leaves].sort(), answers.map((a) => a.leaf).sort());
  assert.equal(merkleRoot(closed.leaves as Hex[]), closed.root);
  for (const answer of answers) {
    const { proof } = await anonymous.getForecastProof({ windowId: window.windowId }, answer.leaf);
    assert.equal(verifyProof(proof as Hex[], closed.root as Hex, answer.leaf), true);
  }
  await write(keeper, d.shared.anchor, protocolAbi.anchor, "anchor", [closed.root]);
  const anchored = await wait("anchor visible", async () => {
    const found = await anonymous.getForecastWindow({ windowId: window.windowId });
    return found.anchor;
  });
  assert.equal(anchored.root, closed.root);
  assert.equal(anchored.by.toLowerCase(), keeper.address.toLowerCase());

  // --- Propose, finalize unchallenged, distribute fees, redeem -------------------------------------
  await jumpChainTo(closeAt);
  await requireRemaining(alpha, "proposal", proposalDeadline, PROPOSE_SECONDS);
  const proposed = await write(proposer, d.generation.resolution, protocolAbi.resolution, "propose", [
    marketId,
    0, // YES
    keccak256(toBytes("local-alpha-evidence")),
    "ipfs://local-alpha-evidence",
  ]);
  const challengeEnd = BigInt(events(proposed, protocolAbi.resolution, "Proposed")[0]!.args.challengeEnd);
  const proposal = await wait("market PROPOSED", async () => {
    const found = await anonymous.getMarket(ref);
    return found.market.state === "PROPOSED" ? found : null;
  });
  assert.equal(proposal.proposal?.outcome, "YES");
  await jumpChainTo(challengeEnd);
  await write(keeper, d.generation.resolution, protocolAbi.resolution, "finalizeUnchallenged", [marketId]);
  await wait("market FINAL", async () => (await anonymous.getMarket(ref)).market.state === "FINAL");
  const distributed = await write(keeper, markets, protocolAbi.markets, "distributeFees", [marketId]);
  const feesEvent = events(distributed, protocolAbi.markets, "FeesDistributed")[0]!.args;
  const redeemed = await write(taker, markets, protocolAbi.markets, "redeem", [marketId]);
  const redeemEvent = events(redeemed, protocolAbi.markets, "PositionRedeemed")[0]!.args;

  // --- What the API shows must match the chain ----------------------------------------------------
  const fees = await wait("fees in the API", async () => (await anonymous.getFees(ref)).fees);
  assert.equal(fees.poolMicros, String(feesEvent.amount));
  assert.ok(BigInt(fees.poolMicros) > 0n);
  assert.equal(fees.keeperTip, String(feesEvent.keeperTip));
  assert.equal(fees.keeper.toLowerCase(), keeper.address.toLowerCase());
  assert.equal(
    ["treasury", "creator", "resolution", "keeperTip", "jurors", "bounty"].reduce(
      (sum, name) => sum + BigInt((fees as Record<string, any>)[name]),
      0n,
    ),
    BigInt(fees.poolMicros),
  );
  // Each side of a fill reads its own part of it, and the fees of all sides are what the chain put in the pool.
  const fillsOf = async (address: string) => (await anonymous.getFills({ address })).items.filter((f) => f.marketId === ref.marketId);
  const taken = await fillsOf(taker.address);
  const made = [...(await fillsOf(walletMaker)), ...(await fillsOf(makerEoa.address))];
  assert.deepEqual(taken.map((f) => [f.role, f.side, f.quantity]), [["TAKER", "YES", "3"], ["TAKER", "YES", "5"]], "newest first");
  assert.deepEqual(made.map((f) => [f.role, f.side, f.quantity]), [["MAKER", "NO", "5"], ["MAKER", "NO", "3"]]);
  assert.ok(taken[0]!.filledAt >= taken[1]!.filledAt && taken[1]!.filledAt > 0);
  assert.equal([...taken, ...made].reduce((sum, f) => sum + BigInt(f.feeMicros), 0n), BigInt(fees.poolMicros));
  // And each account's own: a fee read from the wrong side would keep that sum.
  for (const address of [taker.address, walletMaker, makerEoa.address])
    assert.equal((await fillsOf(address)).reduce((sum, f) => sum + BigInt(f.feeMicros), 0n), await mread<bigint>("feesPaidBy", [marketId, address]), address);
  const final = await wait("FINAL market with distributed fees", async () => {
    const found = await anonymous.getMarket(ref);
    return found.market.feesDistributed ? found : null;
  });
  assert.equal(final.market.state, "FINAL");
  assert.equal(final.market.finalOutcome, "YES");
  const redeemedPosition = await wait("redemption in the API", async () => {
    const found = (await anonymous.getPositions({ address: taker.address })).items.find(
      (p) => p.marketId === ref.marketId,
    );
    return found && BigInt(found.redeemedPayoutMicros) > 0n ? found : null;
  });
  assert.equal(redeemedPosition.redeemedPayoutMicros, String(redeemEvent.payout));
  assert.equal(redeemedPosition.finalOutcome, "YES");
  assert.equal((await anonymous.getSuggestion(suggestionId)).status, "MARKET_CREATED");
  const consensus = (await anonymous.getConsensus(ref)).items.find((c) => c.windowId === window.windowId);
  assert.equal(consensus?.submissions, 2);
  assert.equal(consensus?.contaminated, false);

  // --- Rebuilding equals incremental indexing ------------------------------------------------------
  const indexed = await anonymous.getDeployment();
  const verification = await rebuildChainProjection(
    postgresProtocolIndexStore(alpha.indexerPool),
    d.deploymentId,
    { verify: true, workerId: "local-alpha-verify", reader: alpha.logReader },
  );
  assert.deepEqual(verification.differences, []);
  assert.ok(verification.eventCount > 0);
  assert.equal(indexed.index.stale, false);

  // --- The platform holds no key -------------------------------------------------------------------
  const actorSecrets = Object.values(accounts).map((a) => {
    const privateKey = (a as unknown as { getHdKey(): { privateKey: Uint8Array } }).getHdKey().privateKey;
    return toHex(privateKey).toLowerCase();
  });
  for (const name of ["api", "indexer", "worker"] as PlatformName[]) {
    const process = alpha.platform[name];
    assert.equal(process.exited(), false, name + " is still running");
    assert.doesNotThrow(() => assertNoRoleKeys(process.env), name + " configured environment");
    // The environment the kernel reports for the live process, where /proc exists.
    const live = await alpha.liveEnvironment(name);
    if (live) assert.doesNotThrow(() => assertNoRoleKeys(live), name + " live environment");
    for (const environment of [process.env, live ?? {}])
      for (const value of Object.values(environment))
        for (const secret of actorSecrets)
          assert.ok(!value.toLowerCase().includes(secret.slice(2)), name + " environment carries an actor key");
  }
  await assert.rejects(
    anonymous.createRfq({ marketId: ref.marketId, side: "YES", quantity: "1" }),
    (error: unknown) => error instanceof BlinkApiError && error.status === 401,
  );
}
