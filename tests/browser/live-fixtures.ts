// Response bodies for the stubbed public API in the live market specs. They satisfy the shared
// response schemas, so a drifting fixture shows up as the page's "could not read" state.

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
    noNote: 0,
    unfetched: 0,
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
      noNote: 0,
      unfetched: 0,
    },
    windows,
  };
}

/** The two routes of one market, answering normally. */
export function liveRoutes(id = MARKET_ID) {
  return {
    [`/v1/markets/${id}`]: { body: marketBody() },
    [`/v1/markets/${id}/freshness`]: { body: freshnessBody() },
  };
}

/** One entry of GET /v1/markets: a market and its spec, as marketBody has them, without the proposal and the index. */
export function listItem(id: string, overrides: { state?: string; finalOutcome?: string; replay?: boolean; title?: string; spec?: unknown } = {}) {
  const { market, spec } = marketBody({ ...overrides, id });
  return { market, spec };
}

/** The list route's answer: `items` in id order (oldest first), as the API returns them. */
export function marketsPageBody(items: ReturnType<typeof listItem>[], next: string | null = null) {
  return { items, next, index };
}

/** One entry of the batch route: the level of a market and the consensus of its latest answered window. */
export function batchItem(
  id: string,
  o: { level?: "CURRENT" | "AGING" | "STALE" | "NONE"; consensusBps?: number | null; answers?: number; analysed?: number; windowsBehind?: number } = {},
) {
  const { marketId: _id, windows: _windows, ...freshness } = freshnessBody();
  const answers = o.answers ?? 3;
  return {
    marketId: id,
    freshness: {
      ...freshness,
      level: o.level ?? "CURRENT",
      windowsBehind: o.windowsBehind ?? 0,
      latestWindow: { answers, analysed: o.analysed ?? 2, carried: 0, noNote: 0, unfetched: 0 },
    },
    consensusBps: o.consensusBps === undefined ? 6150 : o.consensusBps,
  };
}

/** The batch route's answer. */
export function batchBody(items: unknown[]) {
  return { items };
}
