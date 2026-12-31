// Response bodies for the stubbed public API in the live market specs. They satisfy the shared
// response schemas, so a drifting fixture shows up as the page's "could not read" state.

import type { StubResponse } from "./helpers.ts";

const DAY = 86_400;
const HOUR = 3_600;
/** The daily deadline of the first window: 2026-12-01 16:00 UTC. */
export const FIRST_DEADLINE = Date.UTC(2026, 11, 1, 16, 0, 0) / 1000;

export const MARKET_ID = "7";
export const MARKET_TITLE = "Will Harbor Lane Foods report FY2026 Q3 GAAP gross margin below 41.00%?";
export const CHANGED_URL = "https://example.com/investors/q3-release?token=SECRET-VALUE#frag";

const address = `0x${"ab".repeat(20)}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const index = { headBlock: 100, indexedBlock: 100, lagSeconds: 0, stale: false };

export function marketBody(overrides: { spec?: unknown; state?: string; finalOutcome?: string; replay?: boolean; id?: string; title?: string; closeAt?: number } = {}) {
  return {
    market: {
      marketId: overrides.id ?? MARKET_ID,
      creator: address,
      class: "A",
      state: overrides.state ?? "OPEN",
      templateId: hash(1),
      specHash: hash(2),
      specUri: "ipfs://spec",
      replay: overrides.replay ?? false,
      openAt: FIRST_DEADLINE - 7 * DAY,
      closeAt: overrides.closeAt ?? FIRST_DEADLINE + 14 * DAY,
      proposalDeadline: FIRST_DEADLINE + 21 * DAY,
      hardDeadline: FIRST_DEADLINE + 24 * DAY,
      maxPairs: "1000",
      mintedPairs: "0",
      escrowMicros: "0",
      feePoolMicros: "0",
      finalOutcome: overrides.finalOutcome ?? null,
      feesDistributed: false,
      creationChallenged: false,
    },
    spec: overrides.spec ?? {
      ok: true,
      spec: {
        schema: "blink.market-spec/0.2",
        title: overrides.title ?? MARKET_TITLE,
        question: "Does the FY2026 Q3 release show a GAAP gross margin below 41.00%?",
        class: "B",
        resolution: {
          yes: "The release states a GAAP gross margin below 41.00%.",
          no: "The release states a GAAP gross margin of 41.00% or more.",
          invalid: "No release is published by the hard deadline.",
        },
        sources: ["https://example.com/investors/q3-release"],
      },
    },
    proposal: null,
    index,
  };
}

export type WindowOptions = {
  scheduledAt: number;
  consensusBps: number | null;
  answers?: number;
  analysed?: number;
  carried?: number;
  noNote?: number;
  unfetched?: number;
  evidence?: { url: string; since: number; observedAt: number; witnesses: number }[];
  evidenceOmitted?: number;
  firstChecked?: number;
};

export function freshnessWindow(o: WindowOptions) {
  const answers = o.answers ?? (o.consensusBps === null ? 0 : 3);
  return {
    scheduledAt: o.scheduledAt,
    answers,
    analysed: o.analysed ?? (answers > 0 ? 2 : 0),
    carried: o.carried ?? (answers > 0 ? answers - 2 : 0),
    noNote: o.noNote ?? 0,
    unfetched: o.unfetched ?? 0,
    evidence: o.evidence ?? [],
    firstChecked: o.firstChecked ?? 0,
    consensusBps: o.consensusBps,
    evidenceOmitted: o.evidenceOmitted ?? 0,
  };
}

/** Four answered windows, one of them with a change from `CHANGED_URL` and two more changes left out. */
export function defaultWindows() {
  const w = (day: number) => FIRST_DEADLINE + day * DAY;
  return [
    freshnessWindow({ scheduledAt: w(0), consensusBps: 5500, firstChecked: 1 }),
    freshnessWindow({ scheduledAt: w(1), consensusBps: 5500 }),
    freshnessWindow({
      scheduledAt: w(2),
      consensusBps: 6150,
      evidence: [{ url: CHANGED_URL, since: w(1) - 2 * HOUR, observedAt: w(2) - HOUR, witnesses: 2 }],
      evidenceOmitted: 2,
    }),
    freshnessWindow({ scheduledAt: w(3), consensusBps: 6150 }),
  ];
}

export function freshnessBody(windows: ReturnType<typeof freshnessWindow>[] = defaultWindows(), level: "CURRENT" | "AGING" | "STALE" | "NONE" = "CURRENT") {
  const latest = windows.at(-1);
  const lastAnswered = [...windows].reverse().find((w) => w.answers > 0);
  return {
    marketId: MARKET_ID,
    asOf: (latest?.scheduledAt ?? FIRST_DEADLINE) + 300,
    lastAnsweredWindow: lastAnswered?.scheduledAt ?? null,
    ageSeconds: lastAnswered === undefined || latest === undefined ? null : latest.scheduledAt + 300 - lastAnswered.scheduledAt,
    windowsBehind: lastAnswered === undefined ? windows.length : windows.filter((w) => w.scheduledAt > lastAnswered.scheduledAt).length,
    level,
    analysedAt: lastAnswered?.scheduledAt ?? null,
    evidenceChangedAt: null,
    latestWindow: {
      answers: latest?.answers ?? 0,
      analysed: latest?.analysed ?? 0,
      carried: latest?.carried ?? 0,
      noNote: latest?.noNote ?? 0,
      unfetched: latest?.unfetched ?? 0,
    },
    windows,
  };
}

/** The routes of one market, answering normally: the market, its freshness and its answers' reasoning. */
export function liveRoutes(id = MARKET_ID) {
  return {
    [`/v1/markets/${id}`]: { body: marketBody() },
    [`/v1/markets/${id}/freshness`]: { body: freshnessBody() },
    ...reasoningRoutes(id),
  };
}

// ---- The answers of a closed window and their forecast notes ----

export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** Three forecasters, as the API writes their addresses (lower case). */
export const FORECASTERS = ["0xa729dc113d38e35d35f435e337a52f2edf89ab24", `0x${"1f".repeat(20)}`, `0x${"3e".repeat(20)}`] as const;
/** The window ids of defaultWindows(), by day: day 3 is the latest window, day 2 the one before. */
export const windowIdOfDay = (day: number) => uuid(100 + day);

export function forecastWindowView(day: number, o: { id?: string; horizon?: 0 | 1; scheduledAt?: number; status?: "OPEN" | "CLOSED" } = {}) {
  const scheduledAt = o.scheduledAt ?? FIRST_DEADLINE + day * DAY;
  const horizon = o.horizon ?? 0;
  return {
    windowId: o.id ?? windowIdOfDay(day),
    horizon,
    horizonType: horizon === 0 ? "DAILY" : "PRE_CLOSE",
    scheduledAt,
    openAt: scheduledAt - HOUR,
    deadline: scheduledAt,
    status: o.status ?? "CLOSED",
    root: null,
    rootAt: null,
  };
}

export function forecastView(o: {
  n: number;
  windowId?: string;
  forecaster?: string;
  probabilityBps?: number;
  contentHash?: string;
  receivedAt?: number;
  withdrawnAt?: number | null;
}) {
  return {
    submissionId: uuid(o.n),
    windowId: o.windowId ?? windowIdOfDay(3),
    forecaster: o.forecaster ?? FORECASTERS[0],
    probabilityBps: o.probabilityBps ?? 9300,
    contentHash: o.contentHash ?? hash(1000 + o.n),
    digest: hash(2000 + o.n),
    leaf: hash(3000 + o.n),
    signature: `0x${"cd".repeat(65)}`,
    verifiedBlock: 100,
    receivedAt: o.receivedAt ?? FIRST_DEADLINE + 3 * DAY - 600,
    withdrawnAt: o.withdrawnAt ?? null,
  };
}

export const NO_CONTENT = hash(0);
export const noteHash = (n: number) => hash(1000 + n);

/** A forecast note in the shape agents publish: a number for the market, extra keys, none of the strict note's other keys. */
export function agentNote(o: {
  summary: string;
  forecaster?: string;
  marketId?: number;
  horizon?: number;
  scheduledAt?: number;
  day?: number;
  tradeTheses?: unknown;
  detail?: string | null;
}) {
  return {
    schema: "blink.forecast-note/0.1",
    marketId: o.marketId ?? Number(MARKET_ID),
    // Notes write the address with capitals; the API answers in lower case.
    forecaster: `0x${(o.forecaster ?? FORECASTERS[0]).slice(2).toUpperCase()}`,
    wallet: "W1",
    horizon: o.horizon ?? 0,
    scheduledAt: o.scheduledAt ?? FIRST_DEADLINE + (o.day ?? 3) * DAY,
    probabilityBps: 9300,
    summary: o.summary,
    marketTitle: MARKET_TITLE,
    threshold: 41,
    liveValue: "A KEY THE PAGE DOES NOT SHOW",
    ...(o.tradeTheses === undefined ? {} : { tradeTheses: o.tradeTheses }),
    ...(o.detail === undefined ? {} : { detail: o.detail }),
  };
}

export const SUMMARIES = [
  "Margin guidance points below the line. The last two releases ran under it.",
  "Freight costs eased, so I expect a figure close to the line.",
  "An earlier quarter printed 40.2%, and nothing since has lifted it.",
  "In the window before, the guidance was still open.",
] as const;

export const forecastsBody = (items: unknown[], nextCursor: string | null = null) => ({ items, nextCursor });

/** GET forecasts answers by the window the query names. */
export const forecastsByWindow =
  (byWindow: Record<string, ReturnType<typeof forecastsBody>>) =>
  (url: URL) => ({ body: byWindow[url.searchParams.get("windowId") ?? ""] ?? forecastsBody([]) });

/** Three answers in the latest window, one in the window before, each with its note. */
export function reasoningRoutes(id = MARKET_ID) {
  const latest = FORECASTERS.map((forecaster, i) => forecastView({ n: i + 1, forecaster, probabilityBps: [9300, 6150, 800][i]! }));
  const before = forecastView({ n: 4, windowId: windowIdOfDay(2), receivedAt: FIRST_DEADLINE + 2 * DAY - 600 });
  return {
    [`/v1/markets/${id}/forecast-windows`]: {
      body: { items: [0, 1, 2, 3].map((day) => forecastWindowView(day)), nextCursor: null },
    },
    [`/v1/markets/${id}/forecasts`]: forecastsByWindow({
      [windowIdOfDay(3)]: forecastsBody(latest),
      [windowIdOfDay(2)]: forecastsBody([before]),
    }),
    ...Object.fromEntries(
      FORECASTERS.map((forecaster, i) => [`/v1/content/${noteHash(i + 1)}`, { body: agentNote({ summary: SUMMARIES[i]!, forecaster, marketId: Number(id) }) }]),
    ),
    [`/v1/content/${noteHash(4)}`]: { body: agentNote({ summary: SUMMARIES[3], day: 2, marketId: Number(id) }) },
  };
}

/** One entry of GET /v1/markets: a market and its spec, as marketBody has them, without the proposal and the index. */
export function listItem(id: string, overrides: { state?: string; finalOutcome?: string; replay?: boolean; title?: string; spec?: unknown; closeAt?: number } = {}) {
  const { market, spec } = marketBody({ ...overrides, id });
  return { market, spec };
}

/** The list route's answer: `items` in id order (oldest first), as the API returns them. */
export function marketsPageBody(items: ReturnType<typeof listItem>[], next: string | null = null) {
  return { items, next, index };
}

/**
 * GET /v1/markets as the API answers it, over `items` given oldest first: `order=desc` lists the newest first, `after`
 * names the id that the page starts after in that order, and `next` is the last id of a page that is not the end.
 */
export function marketsRoute(items: ReturnType<typeof listItem>[]) {
  return (url: URL) => {
    const down = url.searchParams.get("order") === "desc";
    const limit = Number(url.searchParams.get("limit") ?? 20);
    const after = url.searchParams.get("after");
    const ordered = down ? [...items].reverse() : items;
    const rest = after === null ? ordered : ordered.filter(({ market }) => (down ? BigInt(market.marketId) < BigInt(after) : BigInt(market.marketId) > BigInt(after)));
    const page = rest.slice(0, limit);
    return { body: marketsPageBody(page, rest.length > limit ? page.at(-1)!.market.marketId : null) };
  };
}

/** One entry of the batch route: the level of a market and the consensus of its latest answered window. */
export function batchItem(
  id: string,
  o: { level?: "CURRENT" | "AGING" | "STALE" | "NONE"; consensusBps?: number | null; answers?: number; analysed?: number; noNote?: number; unfetched?: number; windowsBehind?: number } = {},
) {
  const { marketId: _id, windows: _windows, ...freshness } = freshnessBody();
  const answers = o.answers ?? 3;
  return {
    marketId: id,
    freshness: {
      ...freshness,
      level: o.level ?? "CURRENT",
      windowsBehind: o.windowsBehind ?? 0,
      latestWindow: { answers, analysed: o.analysed ?? 2, carried: 0, noNote: o.noNote ?? 0, unfetched: o.unfetched ?? 0 },
    },
    consensusBps: o.consensusBps === undefined ? 6150 : o.consensusBps,
  };
}

/** The batch route's answer. */
export function batchBody(items: unknown[]) {
  return { items };
}

// ---- One agent's account and positions, for the dashboard ----

/** The creator of every market above. */
export const AGENT = address;

const role = { hasRole: false, active: false, stakeMicros: "0", exitRequestedAt: null, openObligations: 0, credit: 0 };
const staked = { ...role, hasRole: true, active: true, stakeMicros: "100000000" };

/** The parts of GET /v1/deployment the dashboard reads: no `collateral` is 6-decimal bUSD. */
export function deploymentBody(collateral?: { decimals: number }) {
  return { deployment: { schema: "blink.deployment/2", ...(collateral && { collateral }), params: { roleExitCooldown: DAY, minRoleStake: String(100n * 10n ** BigInt(collateral?.decimals ?? 6)) } }, index };
}

/** A juror whose rewards were last counted at 0.25 of a 6-decimal token. */
export const JUROR = { address, staked: `500${"0".repeat(18)}`, pendingUnstake: "0", unstakeReadyAt: 0, openVotes: 1, rewardsOwed: "250000" };

/** A role the address is leaving since `since`: the contract takes it as inactive from the request on. */
export const leavingRole = (since: number, o: { stakeMicros?: string; openObligations?: number } = {}) => ({ ...staked, hasRole: false, active: false, exitRequestedAt: since, ...o });
/** A role whose stake a slash has taken below the minimum. */
export const shortRole = (stakeMicros = "90000000") => ({ ...staked, hasRole: false, stakeMicros });

export function accountBody(overrides: { index?: typeof index; juror?: typeof JUROR; roles?: Record<string, typeof role | ReturnType<typeof leavingRole>> } = {}) {
  return {
    address,
    registered: true,
    creditAt: FIRST_DEADLINE,
    roles: { CREATOR: staked, MAKER: role, TAKER: staked, FORECASTER: role, PROPOSER: role, CHALLENGER: role, JUROR: { ...role, hasRole: true }, ...overrides.roles },
    juror: overrides.juror ?? null,
    index: overrides.index ?? index,
  };
}

export type PositionOptions = {
  yesShares?: string;
  noShares?: string;
  costMicros?: string;
  marketState?: string;
  finalOutcome?: string;
  payoutMicros?: string;
  redeemedPayoutMicros?: string;
};

export function agentPosition(marketId: string, o: PositionOptions = {}) {
  return {
    marketId,
    account: address,
    yesShares: o.yesShares ?? "0",
    noShares: o.noShares ?? "0",
    takerBoughtShares: "0",
    redeemedPayoutMicros: o.redeemedPayoutMicros ?? "0",
    ...(o.costMicros === undefined ? {} : { costMicros: o.costMicros }),
    marketState: o.marketState ?? "OPEN",
    finalOutcome: o.finalOutcome ?? null,
    payoutMicros: o.payoutMicros ?? null,
  };
}

export function positionsBody(items: ReturnType<typeof agentPosition>[], next: string | null = null) {
  return { items, next, index };
}

/** One fill of the agent: `quantity` shares of `side` at `priceBps`, in a deployment whose share pays `unit`. */
export function agentFill(marketId: string, o: { n?: number; role?: "TAKER" | "MAKER"; side?: "YES" | "NO"; quantity?: string; priceBps?: number; feeMicros?: string; filledAt?: number; unit?: bigint } = {}) {
  const { n = Number(marketId), quantity = "1", priceBps = 5000, unit = 1_000_000n } = o;
  return {
    marketId,
    digest: hash(1000 + n),
    txHash: hash(2000 + n),
    blockNumber: String(100 + n),
    filledAt: o.filledAt ?? FIRST_DEADLINE + n,
    role: o.role ?? "TAKER",
    counterparty: `0x${"cd".repeat(20)}`,
    side: o.side ?? "YES",
    quantity,
    priceBps,
    costMicros: ((BigInt(quantity) * unit * BigInt(priceBps)) / 10_000n).toString(),
    feeMicros: o.feeMicros ?? "0",
  };
}

export function fillsBody(items: ReturnType<typeof agentFill>[], next: string | null = null) {
  return { items, next, index };
}

// ---- The agent of the dashboard specs ----

export const FAR = 4_000_000_000;
/** An agent that created markets 7 to 16, can claim one payout, waits for one result and holds one open position. */
export function agentRoutes(overrides: Record<string, StubResponse> = {}): Record<string, StubResponse> {
  const account = `/v1/accounts/${AGENT}`;
  const markets = Array.from({ length: 10 }, (_, i) => listItem(String(i + 7), { closeAt: FAR, ...(i === 0 ? {} : { title: `Testnet question ${i + 7}` }) }));
  return {
    [account]: { body: accountBody() },
    "/v1/deployment": { body: deploymentBody() },
    [`${account}/positions`]: {
      body: positionsBody([
        agentPosition("7", { yesShares: "4" }),
        agentPosition("8", { noShares: "2", marketState: "PROPOSED" }),
        agentPosition("9", { yesShares: "3", marketState: "FINAL", finalOutcome: "YES", payoutMicros: "3000000" }),
        agentPosition("10", { marketState: "FINAL", finalOutcome: "NO", payoutMicros: "0", redeemedPayoutMicros: "5000000" }),
      ]),
    },
    [`${account}/fills`]: {
      body: fillsBody([
        agentFill("10", { side: "NO", quantity: "5", priceBps: 4000, feeMicros: "25000" }),
        agentFill("9", { quantity: "3", priceBps: 6200, role: "MAKER" }),
        agentFill("8", { side: "NO", quantity: "2", priceBps: 3000 }),
        agentFill("7", { quantity: "4", priceBps: 5500, feeMicros: "11000" }),
      ]),
    },
    "/v1/markets": { body: marketsPageBody(markets) },
    [`/v1/forecasters/${AGENT}`]: { body: { address: AGENT, n: 18, meanBrier: 0.12555, weightNumerator: "2489", weightDenominator: "20000" } },
    ...overrides,
  };
}
