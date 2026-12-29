import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256 } from "viem";
import {
  FreshnessBatchQuery,
  FreshnessQuery,
  MarketFreshness,
  MarketFreshnessBatch,
  apiContracts,
  capWindowEvidence,
  type FreshnessView,
} from "../packages/schemas/src/index.ts";
import {
  getMarketFreshness,
  type FreshnessClient,
} from "../packages/client/src/freshness.ts";
import { createFreshnessReader } from "../packages/application/src/freshness.ts";
import { IdentityError } from "../packages/application/src/identity.ts";
import { MARKETS, ORIGIN, forecastFixture, type ForecastFixture } from "./helpers/forecast-fixture.ts";
import {
  DAY,
  bytesOf,
  countingStore,
  forecasterAddress,
  freshSalt,
  memoryContent,
  noteBytes,
  seed,
  type MemoryContent,
  type SeedWindow,
} from "./helpers/freshness-data.ts";

const MIB = 1024 * 1024;
const ROUTE = (id: number | string = 1, query = "") => `/v1/markets/${id}/freshness${query}`;

/** A client over the existing public routes of the fixture's app, and the content the test stored. */
function injectClient(fx: ForecastFixture, content: MemoryContent): FreshnessClient {
  const get = async (url: string) => {
    const res = await fx.get(url);
    if (res.statusCode >= 400)
      throw Object.assign(new Error(res.body), { status: res.statusCode });
    return res.json();
  };
  const page = (page: { limit?: number; cursor?: string } = {}) =>
    `limit=${page.limit ?? 100}` + (page.cursor ? `&cursor=${encodeURIComponent(page.cursor)}` : "");
  return {
    getDeployment: async () => ({ deployment: { generation: { markets: MARKETS } } }),
    listForecastWindows: (ref, p) => get(`/v1/markets/${ref.marketId}/forecast-windows?${page(p)}`),
    getConsensus: (ref, p) => get(`/v1/markets/${ref.marketId}/consensus?${page(p)}`),
    listForecasts: (ref, q) =>
      get(`/v1/markets/${ref.marketId}/forecasts?${page(q)}&windowId=${q.windowId}`),
    getContent: async (hash) => {
      const bytes = content.read(hash);
      if (!bytes) throw Object.assign(new Error("NOT_FOUND"), { status: 404 });
      return bytes;
    },
  };
}

async function readRoute(fx: ForecastFixture, query = "", id: number | string = 1) {
  const res = await fx.get(ROUTE(id, query));
  assert.equal(res.statusCode, 200, res.body);
  return { res, body: MarketFreshness.parse(res.json()) };
}

/**
 * The parity check: the route and getMarketFreshness over the same data and the same asOf. The
 * response carries capped evidence, so the client's windows go through capWindowEvidence first; the
 * FreshnessView fields are compared as they are.
 */
async function assertParity(
  fx: ForecastFixture,
  content: MemoryContent,
  options: { windows?: number; notesPerWindow?: number; marketId?: number } = {},
) {
  const marketId = options.marketId ?? 1;
  const windows = options.windows ?? 30;
  const { body } = await readRoute(fx, `?windows=${windows}`, marketId);
  const client = await getMarketFreshness(injectClient(fx, content), String(marketId), {
    asOf: body.asOf,
    windows,
    ...(options.notesPerWindow === undefined ? {} : { notesPerWindow: options.notesPerWindow }),
  });
  const { windows: clientWindows, ...clientView } = client;
  const { windows: routeWindows, marketId: id, ...routeView } = body;
  assert.equal(id, String(marketId));
  assert.deepEqual(routeView, clientView as FreshnessView);
  assert.deepEqual(
    routeWindows.map(({ consensusBps: _consensusBps, ...w }) => w),
    clientWindows.map((w) => capWindowEvidence(w)),
  );
  return { body, client };
}

const closed = (k: number) => -k * DAY;
/** The scheduledAt of a window `k` days before the origin. */
const at = (k: number) => ORIGIN - k * DAY;
const note = (who: number, k: number, patch: Partial<Parameters<typeof noteBytes>[0]> = {}) =>
  noteBytes({
    forecaster: forecasterAddress(who),
    scheduledAt: at(k),
    salt: freshSalt(),
    ...patch,
  });

async function withFixture<T>(
  options: Parameters<typeof forecastFixture>[0],
  run: (fx: ForecastFixture) => Promise<T>,
) {
  // Each test has its own database, a copy of one migrated once: this file starts dozens of them.
  const fx = await forecastFixture({ ...options, fromSnapshot: true });
  try {
    return await run(fx);
  } finally {
    await fx.close();
  }
}

// ---- parity with the client ---------------------------------------------------------------------

test("the route returns a FreshnessView equal to getMarketFreshness over the same market (parity)", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store }, async (fx) => {
    const a = "https://example.com/a";
    // Six closed windows: 1 to 3 answered by all three forecasters, 4 by one carry-forward, 5 and 6 unanswered.
    const answers = (k: number, patch: (who: number) => Partial<Parameters<typeof noteBytes>[0]> = () => ({})) =>
      [0, 1, 2].map((who) => ({ who, hash: content.put(note(who, k, patch(who))) }));
    const windows: SeedWindow[] = [
      { deadlineIn: closed(6), answers: answers(6, () => ({ changed: ["https://example.com/b"] })) },
      {
        deadlineIn: closed(5),
        // Two analysis notes report the same source (witnesses 2); the third names another market.
        answers: answers(5, (who) => (who === 2 ? { marketId: "2" } : { changed: [a] })),
      },
      { deadlineIn: closed(4), answers: answers(4) },
      {
        deadlineIn: closed(3),
        answers: [{ who: 0, hash: content.put(note(0, 3, { kind: "carry_forward" })) }],
      },
      { deadlineIn: closed(2) },
      { deadlineIn: closed(1) },
    ];
    await seed(fx, windows);
    const { body } = await assertParity(fx, content);
    assert.equal(body.level, "AGING");
    assert.equal(body.windowsBehind, 2);
    assert.equal(body.lastAnsweredWindow, at(3));
    assert.equal(body.asOf, ORIGIN);
    const second = body.windows.find((w) => w.scheduledAt === at(5))!;
    assert.deepEqual(second.evidence.map((e) => [e.url, e.witnesses]), [[a, 2]]);
    assert.equal(second.noNote, 1);
    assert.equal(body.windows.length, 6);
    // Notes per deadline of the client's default and the route's fixed 20 agree.
    assert.equal(body.windows.at(-1)!.answers, 0);
  });
});

test("windowsBehind, level, analysedAt and evidenceChangedAt match the client for a market with a gap of two windows, and one more unanswered window reads STALE", async () => {
  const content = memoryContent();
  const clock = { ms: 0 };
  await withFixture({ content: content.store, freshness: { clock: () => clock.ms } }, async (fx) => {
    await seed(fx, [
      {
        deadlineIn: closed(4),
        answers: [{ who: 0, hash: content.put(note(0, 4, { changed: ["https://example.com/a"] })) }],
      },
      { deadlineIn: closed(3) },
      { deadlineIn: closed(2) },
    ]);
    const { body } = await assertParity(fx, content);
    assert.equal(body.windowsBehind, 2);
    assert.equal(body.level, "AGING");
    assert.equal(body.analysedAt, at(4));
    assert.equal(body.evidenceChangedAt, at(4) - 1800);
    // One more unanswered window: three behind.
    await seed(fx, [{ deadlineIn: closed(1) }]);
    clock.ms = 31_000;
    const stale = (await assertParity(fx, content)).body;
    assert.equal(stale.windowsBehind, 3);
    assert.equal(stale.level, "STALE");
  });
});

test("a window with more than 5 changed sources returns the newest 5 and evidenceOmitted for the rest; evidenceChangedAt equals the client's over the uncapped windows", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store }, async (fx) => {
    const urls = Array.from({ length: 12 }, (_, i) => `https://example.com/source-${i}`);
    await seed(fx, [
      {
        deadlineIn: closed(1),
        answers: [{ who: 0, hash: content.put(note(0, 1, { changed: urls })) }],
      },
    ]);
    const { body, client } = await assertParity(fx, content);
    const window = body.windows[0]!;
    assert.equal(window.evidence.length, 5);
    assert.equal(window.evidenceOmitted, 7);
    // Newest first: the note gives source i the observation time scheduledAt - 1800 + i.
    assert.deepEqual(
      window.evidence.map((e) => e.url),
      urls.slice(-5).reverse(),
    );
    // The uncapped client window holds all 12, and the level inputs are the same.
    assert.equal(client.windows[0]!.evidence.length, 12);
    assert.equal(body.evidenceChangedAt, client.evidenceChangedAt);
    assert.equal(body.evidenceChangedAt, at(1) - 1800 + 11);
  });
});

test("a response built from the widest notes inside the note-byte budget is below 1 MiB and parses with the schema", async () => {
  // A note holds at most 64 KiB, so 400 sources of 2,048 characters per window cannot come from
  // valid notes; the schema-level worst case is pinned in freshness-schema.test.ts. This is the most
  // the route can carry from notes inside the note-byte budget: long urls made of '"' (two bytes
  // on the wire) and of 4-byte characters, five forecasters per window, 60 windows.
  const content = memoryContent();
  await withFixture({ content: content.store }, async (fx) => {
    const url = (kind: number, who: number, k: number, i: number) => {
      const head = `https://a.example/${kind}/${who}/${k}/${i}/`;
      const filler = kind === 0 ? '"' : "\u{1F600}";
      return head + filler.repeat(Math.min(2048, kind === 0 ? 2048 : 1000) - [...head].length);
    };
    const windows: SeedWindow[] = [];
    for (let k = 60; k >= 1; k--)
      windows.push({
        deadlineIn: closed(k),
        answers: [0, 1, 2, 3, 4].map((who) => ({
          who,
          hash: content.put(
            note(who, k, {
              changed: Array.from({ length: 6 }, (_, i) => url(i % 2, who, k, i)),
            }),
          ),
        })),
      });
    await seed(fx, windows);
    const res = await fx.get(ROUTE(1, "?windows=60"));
    assert.equal(res.statusCode, 200);
    assert.ok(Buffer.byteLength(res.body) < MIB, "response bytes: " + Buffer.byteLength(res.body));
    const body = MarketFreshness.parse(res.json());
    assert.equal(body.windows.length, 60);
    for (const w of body.windows) {
      assert.ok(w.evidence.length >= 1 && w.evidence.length <= 5);
      assert.equal(w.evidence.length + w.evidenceOmitted, 30);
    }
  });
});

test("a deadline with a daily and a pre-close window reads the first N notes across both and reports the rest unfetched, as the client does", async () => {
  const content = memoryContent();
  // The batch route (Task 3) reads 5 notes per deadline; the single route has a test-only option for it.
  await withFixture({ content: content.store, freshness: { notesPerDeadline: 5 } }, async (fx) => {
    const forecasters = [0, 1, 2, 3];
    const daily = "https://example.com/daily";
    await seed(fx, [
      {
        deadlineIn: closed(1),
        horizon: 0,
        answers: forecasters.map((who) => ({
          who,
          hash: content.put(note(who, 1, { horizon: 0, changed: [daily] })),
        })),
      },
      {
        deadlineIn: closed(1),
        horizon: 1,
        answers: forecasters.map((who) => ({
          who,
          hash: content.put(note(who, 1, { horizon: 1, kind: "carry_forward" })),
        })),
      },
    ]);
    const { body } = await assertParity(fx, content, { notesPerWindow: 5 });
    assert.equal(body.windows.length, 1);
    // The daily notes are analyses and the pre-close notes carry forward, so only a daily-first pool
    // gives 4 analysed and 1 carried; a pre-close-first pool would give 1 analysed and 4 carried.
    assert.deepEqual(body.latestWindow, { answers: 8, analysed: 4, carried: 1, noNote: 0, unfetched: 3 });
    assert.deepEqual(body.windows[0]!.evidence.map((e) => e.url), [daily]);
    // The first 4 of the daily window and the first of the pre-close window: a per-window limit would read 8.
    assert.equal(content.counts.reads, 5);
  });
});

test("a market with 150 windows computes only the latest 60 deadlines, and windows 30, 10 and 1 each equal the client with that windows value", async () => {
  const content = memoryContent();
  const counted: { store?: ReturnType<typeof countingStore> } = {};
  await withFixture(
    { content: content.store, wrapStore: (s) => (counted.store = countingStore(s)).store },
    async (fx) => {
      const windows: SeedWindow[] = [];
      for (let k = 150; k >= 1; k--)
        windows.push({
          deadlineIn: closed(k),
          answers: k % 3 === 0 ? [] : [{ who: 0, hash: content.put(note(0, k)) }],
        });
      await seed(fx, windows);
      const store = counted.store!;
      store.reset();
      const sixty = await readRoute(fx, "?windows=60");
      assert.equal(sixty.body.windows.length, 60);
      assert.equal(sixty.body.windows[0]!.scheduledAt, at(60));
      assert.equal(sixty.body.windows[59]!.scheduledAt, at(1));
      // One read of the latest windows (2 rows per deadline asked for) and one of the answers (60 deadlines).
      assert.deepEqual(store.lastArgs.latestClosedWindows, ["1", 120]);
      assert.equal(store.calls.latestClosedWindows, 1);
      assert.equal((store.lastArgs.closedAnswerRows![0] as unknown[]).length, 60);
      for (const windowsValue of [30, 10, 1]) {
        const { body } = await assertParity(fx, content, { windows: windowsValue });
        assert.equal(body.windows.length, windowsValue);
      }
      // All four answers came from one computation.
      assert.equal(store.calls.latestClosedWindows, 1);
      // The default is 30.
      assert.equal((await readRoute(fx)).body.windows.length, 30);
    },
  );
});

test("a daily and a pre-close window on one deadline count as one window, and consensusBps is the pre-close window's", async () => {
  await withFixture({}, async (fx) => {
    await seed(fx, [
      { deadlineIn: closed(2), horizon: 0, answers: [{ who: 0 }, { who: 1 }] },
      { deadlineIn: closed(1), horizon: 0, answers: [{ who: 0 }, { who: 1 }, { who: 2 }] },
      // Same deadline as the one above, but the forecasters answered differently.
      { deadlineIn: closed(1), horizon: 1, answers: [{ who: 2 }, { who: 3 }] },
    ]);
    const { body } = await readRoute(fx);
    assert.equal(body.windows.length, 2);
    const shared = body.windows[1]!;
    assert.equal(shared.answers, 5);
    const consensus = (await fx.get("/v1/markets/1/consensus?limit=100")).json().items as {
      scheduledAt: number;
      horizon: 0 | 1;
      probabilityBps: number;
    }[];
    const preClose = consensus.find((c) => c.scheduledAt === at(1) && c.horizon === 1)!;
    const daily = consensus.find((c) => c.scheduledAt === at(1) && c.horizon === 0)!;
    assert.notEqual(preClose.probabilityBps, daily.probabilityBps);
    assert.equal(shared.consensusBps, preClose.probabilityBps);
  });
});

test("a deadline whose pre-close window has no answers shows the daily window's consensus, and is null only when neither window has answers", async () => {
  await withFixture({}, async (fx) => {
    await seed(fx, [
      { deadlineIn: closed(3), horizon: 0, answers: [{ who: 0 }, { who: 1 }] },
      { deadlineIn: closed(2), horizon: 0 },
      // The daily window has answers and the pre-close window of the same deadline has none.
      { deadlineIn: closed(2), horizon: 1 },
      { deadlineIn: closed(1), horizon: 0, answers: [{ who: 2 }, { who: 3 }] },
      { deadlineIn: closed(1), horizon: 1 },
    ]);
    const { body } = await readRoute(fx);
    assert.equal(body.windows.length, 3);
    const consensus = (await fx.get("/v1/markets/1/consensus?limit=100")).json().items as {
      scheduledAt: number;
      horizon: 0 | 1;
      probabilityBps: number | null;
    }[];
    const dailyOf = (k: number) =>
      consensus.find((c) => c.scheduledAt === at(k) && c.horizon === 0)!.probabilityBps;
    const preCloseOf = (k: number) =>
      consensus.find((c) => c.scheduledAt === at(k) && c.horizon === 1)!.probabilityBps;
    assert.ok(dailyOf(1) !== null);
    assert.equal(preCloseOf(1), null);
    assert.equal(body.windows[2]!.answers, 2);
    assert.equal(body.windows[2]!.consensusBps, dailyOf(1));
    // A deadline with no answers in either window has none.
    assert.equal(preCloseOf(2), null);
    assert.equal(dailyOf(2), null);
    assert.equal(body.windows[1]!.consensusBps, null);
    assert.equal(body.windows[0]!.consensusBps, dailyOf(3));
  });
});

test("consensusBps equals the consensus route's value for each window, and is null for a window with no answers", async () => {
  await withFixture({}, async (fx) => {
    await seed(fx, [
      { deadlineIn: closed(4), answers: [{ who: 0 }, { who: 1 }] },
      { deadlineIn: closed(3), answers: [{ who: 1 }, { who: 2 }, { who: 3 }] },
      { deadlineIn: closed(2) },
      { deadlineIn: closed(1), answers: [{ who: 4 }] },
    ]);
    const { body } = await readRoute(fx);
    const consensus = (await fx.get("/v1/markets/1/consensus?limit=100")).json().items as {
      scheduledAt: number;
      probabilityBps: number | null;
    }[];
    assert.equal(consensus.length, 4);
    for (const w of body.windows)
      assert.equal(
        w.consensusBps,
        consensus.find((c) => c.scheduledAt === w.scheduledAt)!.probabilityBps,
        String(w.scheduledAt),
      );
    assert.equal(body.windows[2]!.consensusBps, null);
    assert.ok(body.windows[0]!.consensusBps !== null);
  });
});

test("a missing note, an invalid note, a note for another window and an oversized note each count as noNote and never fail the call", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store }, async (fx) => {
    const huge = new Uint8Array(65_537).fill(0x20);
    await seed(fx, [
      {
        deadlineIn: closed(1),
        answers: [
          { who: 0, hash: content.put(note(0, 1)) },
          // No object is stored at this hash.
          { who: 1, hash: "0x" + "ab".repeat(32) },
          // Stored bytes that are not a note.
          { who: 2, hash: content.put(new TextEncoder().encode("not json at all")) },
          // A note for another window of the same forecaster.
          { who: 3, hash: content.put(note(3, 2)) },
          // A note over the size limit: its bytes are never read.
          { who: 4, hash: content.put(huge) },
          // And a note that belongs to another market.
          { who: 5, hash: content.put(note(5, 1, { marketId: "9" })) },
        ],
      },
    ]);
    const { body } = await assertParity(fx, content);
    assert.deepEqual(body.latestWindow, { answers: 6, analysed: 1, carried: 0, noNote: 5, unfetched: 0 });
    // Six lookups. The missing note and the oversized object (looked up, its bytes never read) are
    // the two that gave no bytes.
    assert.equal(content.counts.lookups, 6);
    assert.equal(content.counts.reads, 4);
  });
});

test("answers beyond 20 with content count as unfetched, and answers with NO_CONTENT_HASH as noNote", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store }, async (fx) => {
    const withNote = Array.from({ length: 22 }, (_, who) => ({ who, hash: content.put(note(who, 1)) }));
    await seed(fx, [
      { deadlineIn: closed(1), answers: [{ who: 22 }, { who: 23 }, ...withNote] },
    ]);
    const { body } = await assertParity(fx, content);
    assert.deepEqual(body.latestWindow, { answers: 24, analysed: 20, carried: 0, noNote: 2, unfetched: 2 });
    assert.equal(content.counts.reads, 20);
  });
});

test("a withdrawn answer is not counted", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store }, async (fx) => {
    await seed(fx, [
      {
        deadlineIn: closed(1),
        answers: [
          { who: 0, hash: content.put(note(0, 1)) },
          { who: 1, hash: content.put(note(1, 1)), withdrawn: true },
        ],
      },
    ]);
    const { body } = await assertParity(fx, content);
    assert.equal(body.latestWindow.answers, 1);
    assert.equal(content.counts.reads, 1);
  });
});

test("a sealed (open) window is not read", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store }, async (fx) => {
    const sealedHash = content.put(note(1, -1));
    await seed(fx, [
      { deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(note(0, 1)) }] },
      // Open now (its deadline is in an hour) and upcoming.
      { deadlineIn: 3600, answers: [{ who: 1, hash: sealedHash }] },
      { deadlineIn: 3 * DAY },
    ]);
    const { body } = await assertParity(fx, content);
    assert.deepEqual(body.windows.map((w) => w.scheduledAt), [at(1)]);
    assert.equal(content.counts.lookups, 1);
  });
});

test("a market with no closed window reads NONE with no windows", async () => {
  await withFixture({}, async (fx) => {
    await seed(fx, [{ deadlineIn: 3600 }]);
    const { body } = await readRoute(fx);
    assert.equal(body.level, "NONE");
    assert.deepEqual(body.windows, []);
    assert.equal(body.windowsBehind, 0);
  });
});

// ---- errors, headers, query ---------------------------------------------------------------------

test("an unknown market is 404, not cached, and a 4xx carries no-store", async () => {
  await withFixture({}, async (fx) => {
    let lookups = 0;
    const market = fx.reader.market.bind(fx.reader);
    fx.reader.market = async (id: string) => (lookups++, market(id));
    for (let i = 1; i <= 2; i++) {
      const res = await fx.get(ROUTE(99));
      assert.equal(res.statusCode, 404);
      assert.equal(res.json().code, "NOT_FOUND");
      assert.equal(res.headers["cache-control"], "no-store");
      assert.equal(lookups, i, "an unknown id is looked up every time and creates no cache entry");
    }
  });
});

test("windows outside 1..60 or an unknown query key is 400 INVALID_REQUEST", async () => {
  await withFixture({}, async (fx) => {
    for (const query of [
      "?windows=0",
      "?windows=61",
      "?windows=-1",
      "?windows=1.5",
      "?windows=abc",
      "?asOf=1",
      "?notesPerWindow=5",
      "?deploymentId=d1",
      "?windows=5&windows=6",
    ]) {
      const res = await fx.get(ROUTE(1, query));
      assert.equal(res.statusCode, 400, query);
      assert.equal(res.json().code, "INVALID_REQUEST", query);
      assert.equal(res.headers["cache-control"], "no-store", query);
    }
    for (const id of ["0", "abc", "-1", "1.5"])
      assert.equal((await fx.get(ROUTE(id))).statusCode, 400, id);
    for (const query of ["", "?windows=1", "?windows=60"])
      assert.equal((await fx.get(ROUTE(1, query))).statusCode, 200, query);
  });
});

test("a 200 carries Cache-Control public, max-age=60, and an anonymous call needs no key", async () => {
  await withFixture({}, async (fx) => {
    const res = await fx.app.inject({ method: "GET", url: ROUTE(1) });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "public, max-age=60");
    assert.match(String(res.headers["content-type"]), /^application\/json/);
  });
});

test("a content store that throws makes the call 503 CONTENT_UNAVAILABLE and caches nothing", async () => {
  const content = memoryContent();
  const counted: { store?: ReturnType<typeof countingStore> } = {};
  await withFixture(
    { content: content.store, wrapStore: (s) => (counted.store = countingStore(s)).store },
    async (fx) => {
      await seed(fx, [
        { deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(note(0, 1)) }] },
      ]);
      content.control.failWith = new Error("the object store is unreachable");
      const failed = await fx.get(ROUTE(1));
      assert.equal(failed.statusCode, 503);
      assert.equal(failed.json().code, "CONTENT_UNAVAILABLE");
      assert.equal(failed.json().retryable, false);
      assert.equal(failed.headers["cache-control"], "no-store");
      assert.equal(JSON.stringify(failed.json()).includes("unreachable"), false, "no detail leaks");
      content.control.failWith = null;
      const nowCalls = counted.store!.calls.now!;
      const ok = await fx.get(ROUTE(1));
      assert.equal(ok.statusCode, 200);
      assert.equal(counted.store!.calls.now!, nowCalls + 1, "the failed computation left nothing in the cache");
      assert.equal(ok.json().latestWindow.analysed, 1);
    },
  );
});

test("a failed note read reports the market id, the content hash and the cause to onContentError, and the response gains no detail", async () => {
  const content = memoryContent();
  const reports: { marketId: string; contentHash: string; error: string }[] = [];
  await withFixture(
    {
      content: content.store,
      freshness: { onContentError: (report) => void reports.push(report) },
    },
    async (fx) => {
      const hash = content.put(note(0, 1));
      await seed(fx, [{ deadlineIn: closed(1), answers: [{ who: 0, hash }] }]);
      content.control.failWith = new Error("the object store is unreachable");
      const failed = await fx.get(ROUTE(1));
      assert.equal(failed.statusCode, 503);
      assert.equal(failed.json().code, "CONTENT_UNAVAILABLE");
      assert.equal(JSON.stringify(failed.json()).includes("unreachable"), false, "no detail leaks");
      assert.equal(reports.length, 1);
      assert.equal(reports[0]!.marketId, "1");
      assert.equal(reports[0]!.contentHash, hash.toLowerCase());
      assert.match(reports[0]!.error, /Error: the object store is unreachable/);
    },
  );
});

test("a throwing onContentError does not change the response", async () => {
  const content = memoryContent();
  await withFixture(
    {
      content: content.store,
      freshness: {
        onContentError: () => {
          throw new Error("the log sink is down");
        },
      },
    },
    async (fx) => {
      await seed(fx, [
        { deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(note(0, 1)) }] },
      ]);
      content.control.failWith = new Error("the object store is unreachable");
      const failed = await fx.get(ROUTE(1));
      assert.equal(failed.statusCode, 503);
      assert.equal(failed.json().code, "CONTENT_UNAVAILABLE");
    },
  );
});

test("the contract is a public GET with its own query, and its description says the notes are reported", () => {
  const contract = apiContracts.find((c) => c.path === "/v1/markets/:id/freshness")!;
  assert.ok(contract);
  assert.equal(contract.method, "GET");
  assert.match(contract.access, /^public/);
  assert.deepEqual(Object.keys(contract.query.shape).sort(), ["windows"]);
  assert.match(contract.description ?? "", /reported by forecasters/i);
  assert.match(contract.description ?? "", /1 to 60/);
  assert.equal(FreshnessQuery.parse({}).windows, 30);
});

// ---- cache, cost and bounds ---------------------------------------------------------------------

test("a cold read of the 5-forecaster, 60-deadline fixture costs the 124 queries, 300 lookups and 300 file reads of the design, and a warm repeat costs 3 queries and no note lookup", async () => {
  const content = memoryContent();
  const counted: { store?: ReturnType<typeof countingStore> } = {};
  const clock = { ms: 0 };
  await withFixture(
    {
      content: content.store,
      wrapStore: (s) => (counted.store = countingStore(s)).store,
      freshness: { clock: () => clock.ms },
    },
    async (fx) => {
      const windows: SeedWindow[] = [];
      for (let k = 60; k >= 1; k--)
        windows.push({
          deadlineIn: closed(k),
          answers: [0, 1, 2, 3, 4].map((who) => ({ who, hash: content.put(note(who, k)) })),
        });
      await seed(fx, windows);
      let marketLookups = 0;
      const market = fx.reader.market.bind(fx.reader);
      fx.reader.market = async (id: string) => (marketLookups++, market(id));
      const store = counted.store!;
      store.reset();
      content.reset();
      const cold = await readRoute(fx, "?windows=60");
      assert.equal(cold.body.windows.length, 60);
      assert.deepEqual(store.calls, {
        now: 1,
        latestClosedWindows: 1,
        closedAnswerRows: 1,
        answers: 60,
        creditStats: 60,
      });
      assert.equal(marketLookups, 1);
      assert.equal(store.total() + marketLookups, 124);
      assert.equal(content.counts.lookups, 300);
      assert.equal(content.counts.reads, 300);

      // Within 30 s the response itself is served: nothing is read at all.
      store.reset();
      content.reset();
      clock.ms = 29_000;
      const again = await readRoute(fx, "?windows=60");
      assert.deepEqual(again.body, cold.body);
      assert.equal(store.total(), 0);
      assert.equal(content.counts.lookups, 0);

      // After 30 s it is computed again, but a closed window never changes and a note never
      // changes, so only the clock, the market and the latest windows are read.
      clock.ms = 31_000;
      marketLookups = 0;
      const warm = await readRoute(fx, "?windows=60");
      assert.deepEqual(store.calls, { now: 1, latestClosedWindows: 1 });
      assert.equal(store.total() + marketLookups, 3);
      assert.equal(content.counts.lookups, 0);
      assert.deepEqual({ ...warm.body, asOf: 0 }, { ...cold.body, asOf: 0 });
    },
  );
});

test("a missing note is not looked up again within 60 s; a note uploaded after a first call that found none is read by the first computation after both caches expired", async () => {
  const content = memoryContent();
  const clock = { ms: 0 };
  await withFixture({ content: content.store, freshness: { clock: () => clock.ms } }, async (fx) => {
    const bytes = note(0, 1);
    const late = keccak256(bytes);
    await seed(fx, [{ deadlineIn: closed(1), answers: [{ who: 0, hash: late }] }]);
    assert.equal((await readRoute(fx)).body.latestWindow.noNote, 1);
    assert.equal(content.counts.lookups, 1);
    // The note is uploaded late.
    assert.equal(content.put(bytes), late);
    // The 30 s response cache has expired, the 60 s missing-note cache has not: no lookup, still no note.
    clock.ms = 31_000;
    assert.equal((await readRoute(fx)).body.latestWindow.noNote, 1);
    assert.equal(content.counts.lookups, 1);
    clock.ms = 59_999;
    assert.equal((await readRoute(fx)).body.latestWindow.noNote, 1);
    assert.equal(content.counts.lookups, 1);
    // Both have expired: the first computation reads it.
    clock.ms = 61_000;
    const found = (await readRoute(fx)).body;
    assert.equal(content.counts.lookups, 2);
    assert.equal(found.latestWindow.analysed, 1);
    assert.equal(found.latestWindow.noNote, 0);
  });
});

test("a clock that moves backwards expires both the response cache and a missing-note entry, so each recomputes or looks up again", async () => {
  const content = memoryContent();
  const clock = { ms: 100_000 };
  const counted: { store?: ReturnType<typeof countingStore> } = {};
  await withFixture(
    {
      content: content.store,
      freshness: { clock: () => clock.ms },
      wrapStore: (s) => (counted.store = countingStore(s)).store,
    },
    async (fx) => {
      const bytes = note(0, 1);
      const late = keccak256(bytes);
      await seed(fx, [{ deadlineIn: closed(1), answers: [{ who: 0, hash: late }] }]);
      const store = counted.store!;
      store.reset();
      assert.equal((await readRoute(fx)).body.latestWindow.noNote, 1);
      assert.equal(store.calls.latestClosedWindows, 1);
      assert.equal(content.counts.lookups, 1);
      content.put(bytes);
      // Within both caches' lifetimes, the clock still reads as it did: nothing is recomputed or looked up.
      clock.ms = 100_000 + 10_000;
      assert.equal((await readRoute(fx)).body.latestWindow.noNote, 1);
      assert.equal(store.calls.latestClosedWindows, 1);
      assert.equal(content.counts.lookups, 1);
      // The clock moves back by 60 s (an NTP step): the response is older than "now" and the missing
      // entry expires further ahead than its own lifetime, so neither is trusted.
      clock.ms = 40_000;
      const after = (await readRoute(fx)).body;
      assert.equal(store.calls.latestClosedWindows, 2);
      assert.equal(content.counts.lookups, 2);
      assert.equal(after.latestWindow.analysed, 1);
      assert.equal(after.latestWindow.noNote, 0);
    },
  );
});

test("two simultaneous calls share one computation", async () => {
  const counted: { store?: ReturnType<typeof countingStore> } = {};
  await withFixture({ wrapStore: (s) => (counted.store = countingStore(s)).store }, async (fx) => {
    await seed(fx, [{ deadlineIn: closed(1), answers: [{ who: 0 }] }]);
    counted.store!.reset();
    const [a, b] = await Promise.all([fx.get(ROUTE(1)), fx.get(ROUTE(1, "?windows=5"))]);
    assert.equal(a.statusCode, 200);
    assert.equal(b.statusCode, 200);
    assert.equal(counted.store!.calls.now, 1);
    assert.equal(counted.store!.calls.latestClosedWindows, 1);
    assert.deepEqual(a.json(), b.json());
  });
});

/** A store whose latest-windows read waits until released, to hold computations open. */
function gated<S extends { latestClosedWindows: (marketId: string, limit: number) => Promise<unknown> }>(store: S) {
  let open = false;
  const waiting: (() => void)[] = [];
  const entered: string[] = [];
  const arrivals: { count: number; arrive: () => void }[] = [];
  /** Resolves once `count` reads have reached the gate, held there or let through. */
  const reached = (count: number) =>
    new Promise<void>((arrive) => {
      if (entered.length >= count) arrive();
      else arrivals.push({ count, arrive });
    });
  const release = () => {
    open = true;
    for (const resume of waiting.splice(0)) resume();
  };
  const proxy = new Proxy(store, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver);
      if (name !== "latestClosedWindows") return value;
      return async (marketId: string, limit: number) => {
        entered.push(marketId);
        for (const waiter of arrivals) if (entered.length >= waiter.count) waiter.arrive();
        if (!open) await new Promise<void>((resume) => waiting.push(resume));
        return (value as S["latestClosedWindows"]).call(target, marketId, limit);
      };
    },
  });
  return { store: proxy, entered, reached, release };
}
/**
 * One turn of the event loop, after every pending promise job. Enough for a request that only
 * waits on the fake index to have taken a cold slot, queued for one or been refused.
 */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("at most 2 cold computations run at once; a third waits and runs when one finishes", async (context) => {
  await withFixture({ markets: [1, 2, 3] }, async (fx) => {
    const counted = countingStore(fx.store);
    const gate = gated(counted.store);
    const reader = createFreshnessReader({
      store: gate.store,
      reader: fx.reader,
      content: { getUpTo: async () => null },
      deployment: { markets: MARKETS },
    });
    // The third's wait runs on a mocked timer, so that all but the end of it can pass at once.
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const reads = [1, 2, 3].map((id) => reader.single(String(id), 30));
    await gate.reached(2);
    context.mock.timers.tick(reader.limits.coldWaitMs - 1);
    await turn();
    // A computation reads the database clock as soon as it has a slot, long before the gate: a
    // third one that did not wait is already counted here.
    assert.equal(counted.calls.now, 2, "the third computation waits");
    assert.deepEqual(gate.entered, ["1", "2"]);
    gate.release();
    const results = await Promise.all(reads);
    assert.deepEqual(gate.entered, ["1", "2", "3"]);
    assert.deepEqual(results.map((r) => r.marketId), ["1", "2", "3"]);
    context.mock.timers.reset();
  });
});

test("a request that finds the bounded queue full or waits too long is 503 CONTENT_UNAVAILABLE with Retry-After 1 and caches nothing", async (context) => {
  await withFixture({ markets: [1, 2, 3] }, async (fx) => {
    const gate = gated(fx.store);
    const reader = createFreshnessReader(
      {
        store: gate.store,
        reader: fx.reader,
        content: { getUpTo: async () => null },
        deployment: { markets: MARKETS },
      },
      { limits: { coldConcurrency: 1, coldQueue: 1, coldWaitMs: 60 } },
    );
    const first = reader.single("1", 30);
    await gate.reached(1);
    // From here the wait limit runs on a mocked timer: only tick() moves it. The first computation
    // is held at the gate, and the two requests below never reach the database.
    context.mock.timers.enable({ apis: ["setTimeout"] });
    // Starts a request; the result reads its failure, null while it has none.
    const failureOf = (marketId: string) => {
      let failure: unknown = null;
      void reader.single(marketId, 30).catch((error: unknown) => (failure = error));
      return () => failure;
    };
    // One waits in the queue; the next finds it full and is refused at once.
    const waiting = failureOf("2");
    await turn();
    const refused = failureOf("3");
    await turn();
    const full = refused();
    assert.ok(full instanceof IdentityError, "refused with no time passing");
    assert.equal(full.status, 503);
    assert.equal(full.code, "CONTENT_UNAVAILABLE");
    assert.equal(full.retryable, true);
    assert.equal(full.retryAfterSeconds, 1);
    // The waiting one gives up after coldWaitMs, and not before.
    context.mock.timers.tick(59);
    await turn();
    assert.equal(waiting(), null);
    context.mock.timers.tick(1);
    await turn();
    const timedOut = waiting();
    assert.ok(timedOut instanceof IdentityError);
    assert.equal(timedOut.status, 503);
    assert.equal(timedOut.retryAfterSeconds, 1);
    context.mock.timers.reset();
    gate.release();
    await first;
    // Only the finished computation is cached; the refused ones left nothing behind.
    assert.equal(reader.stats().responses.entries, 1);
    assert.equal(reader.stats().windows.entries, 0);
    const after = await reader.single("2", 30);
    assert.equal(after.marketId, "2");
    assert.equal(reader.stats().responses.entries, 2);
  });
});

test("the route answers 503 with Retry-After 1 and no-store when the cold queue is full", async () => {
  let gate!: ReturnType<typeof gated<ForecastFixture["store"]>>;
  await withFixture(
    {
      markets: [1, 2],
      freshness: { limits: { coldConcurrency: 1, coldQueue: 0 } },
      wrapStore: (s) => (gate = gated(s)).store,
    },
    async (fx) => {
      const first = fx.get(ROUTE(1));
      await gate.reached(1);
      const refused = await fx.get(ROUTE(2));
      assert.equal(refused.statusCode, 503);
      assert.equal(refused.json().code, "CONTENT_UNAVAILABLE");
      assert.equal(refused.json().retryable, true);
      assert.equal(refused.headers["retry-after"], "1");
      assert.equal(refused.headers["cache-control"], "no-store");
      gate.release();
      assert.equal((await first).statusCode, 200);
      // A warm read does not wait, whatever the queue says.
      assert.equal((await fx.get(ROUTE(1))).statusCode, 200);
    },
  );
});

test("windows 1, 10, 30 and 60 on one market create one response cache entry", async () => {
  await withFixture({}, async (fx) => {
    await seed(fx, [{ deadlineIn: closed(1), answers: [{ who: 0 }] }]);
    const reader = createFreshnessReader({
      store: fx.store,
      reader: fx.reader,
      content: { getUpTo: async () => null },
      deployment: { markets: MARKETS },
    });
    for (const windows of [1, 10, 30, 60]) await reader.single("1", windows);
    assert.equal(reader.stats().responses.entries, 1);
    // An unknown market creates no entry.
    await assert.rejects(reader.single("77", 30), (e: unknown) => e instanceof IdentityError && e.status === 404);
    assert.equal(reader.stats().responses.entries, 1);
  });
});

test("the cache bounds are the design's, and each cache evicts the least recently used entry within its bound", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store, markets: [1, 2, 3] }, async (fx) => {
    const defaults = createFreshnessReader({
      store: fx.store,
      reader: fx.reader,
      content: content.store,
      deployment: { markets: MARKETS },
    });
    assert.deepEqual(defaults.limits, {
      responseTtlMs: 30_000,
      responseMaxEntries: 1000,
      responseMaxBytes: 16 * MIB,
      windowMaxEntries: 5000,
      noteMaxBytes: 32 * MIB,
      missingTtlMs: 60_000,
      missingMaxEntries: 10_000,
      singleNoteBudgetBytes: 16 * MIB,
      batchNoteBudgetBytes: 8 * MIB,
      coldConcurrency: 2,
      coldQueue: 8,
      coldWaitMs: 5000,
    });

    await seed(fx, [
      { marketId: 1, deadlineIn: closed(3), answers: [{ who: 0 }] },
      { marketId: 1, deadlineIn: closed(2), answers: [{ who: 0 }] },
      { marketId: 1, deadlineIn: closed(1), answers: [{ who: 0 }] },
      { marketId: 2, deadlineIn: closed(1), answers: [{ who: 0 }] },
      { marketId: 3, deadlineIn: closed(1), answers: [{ who: 0 }] },
    ]);
    const build = (limits: Record<string, number>, clock: { ms: number }) => {
      const counted = countingStore(fx.store);
      return {
        counted,
        reader: createFreshnessReader(
          {
            store: counted.store,
            reader: fx.reader,
            content: content.store,
            deployment: { markets: MARKETS },
          },
          { clock: () => clock.ms, limits },
        ),
      };
    };

    // Response cache: entries. Market 1 is used again, so market 2 is the one evicted.
    {
      const clock = { ms: 0 };
      const { reader, counted } = build({ responseMaxEntries: 2 }, clock);
      await reader.single("1", 30);
      await reader.single("2", 30);
      await reader.single("1", 30);
      await reader.single("3", 30);
      assert.equal(reader.stats().responses.entries, 2);
      counted.reset();
      await reader.single("1", 30);
      assert.equal(counted.total(), 0, "market 1 is still cached");
      await reader.single("2", 30);
      assert.ok(counted.total() > 0, "market 2 was evicted");
      assert.equal(reader.stats().responses.entries, 2);
    }
    // Response cache: bytes.
    {
      const clock = { ms: 0 };
      const one = build({}, clock).reader;
      await one.single("1", 30);
      const size = one.stats().responses.bytes;
      assert.ok(size > 0);
      // Room for market 1's response and one byte more: market 2's response evicts it.
      const { reader } = build({ responseMaxBytes: size + 1 }, clock);
      await reader.single("1", 30);
      assert.equal(reader.stats().responses.entries, 1);
      await reader.single("2", 30);
      assert.equal(reader.stats().responses.entries, 1);
      assert.ok(reader.stats().responses.bytes <= size + 1);
    }
    // Window cache: by deadline. Market 1 has three deadlines, so a cache of three holds exactly them;
    // a fourth evicts the least recently used one.
    {
      const clock = { ms: 0 };
      const { reader, counted } = build({ windowMaxEntries: 3 }, clock);
      await reader.single("1", 30);
      assert.equal(reader.stats().windows.entries, 3);
      await reader.single("2", 30);
      assert.equal(reader.stats().windows.entries, 3);
      clock.ms = 31_000;
      counted.reset();
      await reader.single("1", 30);
      const groups = counted.lastArgs.closedAnswerRows![0] as unknown[];
      assert.equal(groups.length, 1, "only the evicted deadline is read again");
    }
    // Missing-note cache: entries.
    {
      const clock = { ms: 0 };
      await seed(fx, [
        {
          marketId: 1,
          deadlineIn: closed(4),
          answers: [0, 1, 2].map((who) => ({ who, hash: "0x" + (who + 1).toString(16).repeat(64) })),
        },
      ]);
      const { reader } = build({ missingMaxEntries: 2 }, clock);
      await reader.single("1", 30);
      assert.equal(reader.stats().missing.entries, 2);
    }
    // Note cache: bytes.
    {
      const clock = { ms: 0 };
      const hashes = [0, 1, 2].map((who) => content.put(note(who, 5)));
      await seed(fx, [
        { marketId: 1, deadlineIn: closed(5), answers: hashes.map((hash, who) => ({ who, hash })) },
      ]);
      const size = content.read(hashes[0]!)!.length;
      const { reader } = build({ noteMaxBytes: size * 2 + 10 }, clock);
      await reader.single("1", 30);
      assert.equal(reader.stats().notes.entries, 2);
      assert.ok(reader.stats().notes.bytes <= size * 2 + 10);
    }
  });
});

test("the note-byte budget: a computation whose notes total more than 16 MiB reads at most 16 MiB, reports the rest as unfetched, and gives the same result cold and warm", async () => {
  const content = memoryContent();
  const clock = { ms: 0 };
  await withFixture({ content: content.store, freshness: { clock: () => clock.ms }, markets: [1] }, async (fx) => {
    // 300 notes of about 63 KB: 60 deadlines, 5 forecasters.
    const fill = { items: 20, urlChars: 1300, noteChars: 500, summaryChars: 2000 };
    const windows: SeedWindow[] = [];
    for (let k = 60; k >= 1; k--)
      windows.push({
        deadlineIn: closed(k),
        answers: [0, 1, 2, 3, 4].map((who) => {
          const bytes = note(who, k, { fill });
          assert.ok(bytes.length <= 65_536 && bytes.length > 60_000, "note size " + bytes.length);
          return { who, hash: content.put(bytes) };
        }),
      });
    await seed(fx, windows);
    content.reset();
    const cold = (await readRoute(fx, "?windows=60")).body;
    assert.ok(content.counts.bytesRead <= 16 * MIB, "read " + content.counts.bytesRead);
    assert.ok(content.counts.bytesRead > 16 * MIB - 65_536, "the budget is used up to one note: " + content.counts.bytesRead);
    assert.ok(content.counts.reads < 300 && content.counts.reads > 250);
    const unfetched = cold.windows.reduce((sum, w) => sum + w.unfetched, 0);
    const analysed = cold.windows.reduce((sum, w) => sum + w.analysed, 0);
    assert.equal(analysed, content.counts.reads);
    assert.equal(unfetched, 300 - content.counts.reads);
    // The newest windows are read first, so the cut falls on the oldest.
    assert.equal(cold.latestWindow.unfetched, 0);
    assert.ok(cold.windows[0]!.unfetched > 0);

    // Warm: the notes come from the note cache, and the result is the same.
    clock.ms = 31_000;
    content.reset();
    const warm = (await readRoute(fx, "?windows=60")).body;
    assert.deepEqual(warm, cold);
    // No note is read again. The one object that did not fit what was left of the budget is looked
    // up again (its record only, no bytes), because only found notes are cached.
    assert.equal(content.counts.reads, 0);
    assert.ok(content.counts.lookups <= 1);

    // With a note cache that holds almost nothing the notes are read again, and the result is the same.
    const small = createFreshnessReader(
      {
        store: fx.store,
        reader: fx.reader,
        content: content.store,
        deployment: { markets: MARKETS },
      },
      { limits: { noteMaxBytes: 1 } },
    );
    content.reset();
    const bare = await small.single("1", 60);
    assert.ok(content.counts.bytesRead <= 16 * MIB);
    assert.deepEqual(bare, cold);
  });
});

// ---- the batch route (GET /v1/markets/freshness) ------------------------------------------------

const BATCH = (ids: (number | string)[] | string, query = "") =>
  `/v1/markets/freshness?ids=${Array.isArray(ids) ? ids.join(",") : ids}${query}`;
type BatchItem = MarketFreshnessBatch["items"][number];
/** The item as a freshness item; fails the test when it is an error item. */
function freshnessOf(item: BatchItem) {
  if (!("freshness" in item)) throw new Error("expected a freshness item: " + JSON.stringify(item));
  return item;
}
async function readBatch(fx: ForecastFixture, ids: (number | string)[], query = "") {
  const res = await fx.get(BATCH(ids, query));
  assert.equal(res.statusCode, 200, res.body);
  return { res, body: MarketFreshnessBatch.parse(res.json()) };
}
const ids20 = Array.from({ length: 20 }, (_, i) => i + 1);

/**
 * The parity check of the batch: each item equals getMarketFreshness with notesPerWindow 5 for the
 * same market, windows and asOf (the item's own), without its windows array; and consensusBps is the
 * consensus route's value for the latest window with an answer among the windows read.
 */
async function assertBatchParity(
  fx: ForecastFixture,
  content: MemoryContent,
  ids: number[],
  windows: 4 | 10 = 4,
) {
  const { body } = await readBatch(fx, ids, `&windows=${windows}`);
  assert.deepEqual(body.items.map((i) => i.marketId), ids.map(String));
  for (const item of body.items) {
    const { freshness, consensusBps } = freshnessOf(item);
    const client = await getMarketFreshness(injectClient(fx, content), item.marketId, {
      asOf: freshness.asOf,
      windows,
      notesPerWindow: 5,
    });
    const { windows: read, ...view } = client;
    assert.deepEqual(freshness, view as FreshnessView, "market " + item.marketId);
    const latestAnswered = read.filter((w) => w.answers > 0).at(-1);
    const consensus = (await fx.get(`/v1/markets/${item.marketId}/consensus?limit=100`)).json()
      .items as { scheduledAt: number; horizon: 0 | 1; probabilityBps: number | null }[];
    const expected = latestAnswered
      ? consensus
          .filter((c) => c.scheduledAt === latestAnswered.scheduledAt)
          .sort((a, b) => a.horizon - b.horizon)
          .reduce<number | null>((last, c) => c.probabilityBps ?? last, null)
      : null;
    assert.equal(consensusBps, expected, "consensusBps of market " + item.marketId);
  }
  return body;
}

test("a batch item equals getMarketFreshness with notesPerWindow 5 for the same market and windows, without its windows array", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store, markets: [1, 2, 3] }, async (fx) => {
    const a = "https://example.com/a";
    const answers = (marketId: number, k: number, forecasters: number[], changed: string[] = []) =>
      forecasters.map((who) => ({
        who,
        hash: content.put(note(who, k, { marketId: String(marketId), changed })),
      }));
    await seed(fx, [
      // Market 1: six forecasters in the latest window, so one answer is beyond the 5 notes read.
      { marketId: 1, deadlineIn: closed(3), answers: answers(1, 3, [0, 1], [a]) },
      { marketId: 1, deadlineIn: closed(2), answers: answers(1, 2, [0]) },
      { marketId: 1, deadlineIn: closed(1), answers: answers(1, 1, [0, 1, 2, 3, 4, 5], [a]) },
      // Market 2: answered once, then silent for two windows.
      { marketId: 2, deadlineIn: closed(3), answers: answers(2, 3, [1]) },
      { marketId: 2, deadlineIn: closed(2) },
      { marketId: 2, deadlineIn: closed(1) },
      // Market 3: no closed window at all.
    ]);
    const body = await assertBatchParity(fx, content, [1, 2, 3], 4);
    const [one, two, three] = body.items.map(freshnessOf);
    assert.deepEqual(one!.freshness.latestWindow, { answers: 6, analysed: 5, carried: 0, noNote: 0, unfetched: 1 });
    assert.equal(two!.freshness.windowsBehind, 2);
    assert.equal(two!.freshness.level, "AGING");
    assert.equal(three!.freshness.level, "NONE");
    assert.equal(three!.consensusBps, null);
    for (const item of body.items)
      assert.deepEqual(Object.keys(item).sort(), ["consensusBps", "freshness", "marketId"]);
    // The same at windows=10.
    await assertBatchParity(fx, content, [1, 2, 3], 10);
    // The default is 4 windows.
    const defaulted = (await readBatch(fx, [1, 2, 3])).body;
    assert.deepEqual(defaulted, await assertBatchParity(fx, content, [1, 2, 3], 4));
  });
});

test("items come back in request order, whatever the order of the ids", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store, markets: [1, 2, 3] }, async (fx) => {
    await seed(fx, [
      { marketId: 3, deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(note(0, 1, { marketId: "3" })) }] },
      { marketId: 1, deadlineIn: closed(1) },
    ]);
    const { body } = await readBatch(fx, [3, 1, 2]);
    assert.deepEqual(body.items.map((i) => i.marketId), ["3", "1", "2"]);
    assert.equal(freshnessOf(body.items[0]!).freshness.latestWindow.answers, 1);
    assert.equal(freshnessOf(body.items[1]!).freshness.latestWindow.answers, 0);
  });
});

test("an unknown id is an item with error NOT_FOUND and the other items are present", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store, markets: [1, 2] }, async (fx) => {
    await seed(fx, [
      { marketId: 1, deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(note(0, 1)) }] },
      { marketId: 2, deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(note(0, 1, { marketId: "2" })) }] },
    ]);
    const res = await fx.get(BATCH([1, 77, 2]));
    assert.equal(res.statusCode, 200);
    const body = MarketFreshnessBatch.parse(res.json());
    assert.deepEqual(body.items[1], { marketId: "77", error: "NOT_FOUND" });
    assert.equal(freshnessOf(body.items[0]!).freshness.latestWindow.analysed, 1);
    assert.equal(freshnessOf(body.items[2]!).freshness.latestWindow.analysed, 1);
    // A missing market is not a failure of the call.
    assert.equal(res.headers["cache-control"], "public, max-age=60");
  });
});

test("a content failure for one market is an item with UNAVAILABLE, the others are present, the response is no-store and nothing is cached for the failed market", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store, markets: [1, 2] }, async (fx) => {
    const bad = content.put(note(0, 1, { marketId: "2" }));
    await seed(fx, [
      { marketId: 1, deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(note(0, 1)) }] },
      { marketId: 2, deadlineIn: closed(1), answers: [{ who: 0, hash: bad }] },
    ]);
    content.control.failWith = new Error("the object store is unreachable");
    content.control.failFor = new Set([bad]);
    const failed = await fx.get(BATCH([1, 2]));
    assert.equal(failed.statusCode, 200);
    assert.equal(failed.headers["cache-control"], "no-store");
    const body = MarketFreshnessBatch.parse(failed.json());
    assert.deepEqual(body.items[1], { marketId: "2", error: "UNAVAILABLE" });
    assert.equal(freshnessOf(body.items[0]!).freshness.latestWindow.analysed, 1);
    assert.equal(JSON.stringify(failed.json()).includes("unreachable"), false, "no detail leaks");
    // The failure left nothing behind: once the store works again the market is computed.
    content.control.failWith = null;
    const ok = await fx.get(BATCH([1, 2]));
    assert.equal(ok.headers["cache-control"], "public, max-age=60");
    assert.equal(freshnessOf(MarketFreshnessBatch.parse(ok.json()).items[1]!).freshness.latestWindow.analysed, 1);
  });
});

test("a failed note read in a batch calls onContentError once, with the id of the market being read", async () => {
  const content = memoryContent();
  const reports: { marketId: string; contentHash: string; error: string }[] = [];
  await withFixture(
    {
      content: content.store,
      markets: [1, 2],
      freshness: { onContentError: (report) => void reports.push(report) },
    },
    async (fx) => {
      const bad = content.put(note(0, 1, { marketId: "2" }));
      await seed(fx, [
        { marketId: 1, deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(note(0, 1)) }] },
        { marketId: 2, deadlineIn: closed(1), answers: [{ who: 0, hash: bad }] },
      ]);
      content.control.failWith = new Error("the object store is unreachable");
      content.control.failFor = new Set([bad]);
      const res = await fx.get(BATCH([1, 2]));
      assert.deepEqual(MarketFreshnessBatch.parse(res.json()).items[1], {
        marketId: "2",
        error: "UNAVAILABLE",
      });
      assert.equal(reports.length, 1);
      assert.equal(reports[0]!.marketId, "2");
      assert.equal(reports[0]!.contentHash, bad.toLowerCase());
      assert.match(reports[0]!.error, /Error: the object store is unreachable/);
    },
  );
});

test("a duplicate id, 21 ids, no ids, a non-numeric id, windows 3 or 11, a repeated or unknown key is 400 INVALID_REQUEST with no-store", async () => {
  await withFixture({}, async (fx) => {
    const bad = [
      BATCH([1, 1]),
      BATCH(Array.from({ length: 21 }, (_, i) => i + 1)),
      "/v1/markets/freshness",
      "/v1/markets/freshness?ids=",
      BATCH("1,,2"),
      BATCH("abc"),
      BATCH("1,x"),
      BATCH("0"),
      BATCH("-1"),
      BATCH("1", "&windows=3"),
      BATCH("1", "&windows=11"),
      BATCH("1", "&windows=0"),
      BATCH("1", "&windows=abc"),
      BATCH("1", "&windows=4&windows=10"),
      BATCH("1", "&ids=2"),
      BATCH("1", "&notesPerWindow=5"),
      BATCH("1", "&deploymentId=" + "0x" + "00".repeat(32)),
    ];
    for (const url of bad) {
      const res = await fx.get(url);
      assert.equal(res.statusCode, 400, url);
      assert.equal(res.json().code, "INVALID_REQUEST", url);
      assert.equal(res.headers["cache-control"], "no-store", url);
    }
    // The limits themselves are fine: 20 ids, windows 4 and 10.
    for (const url of [BATCH(ids20), BATCH("1", "&windows=4"), BATCH("1", "&windows=10")])
      assert.equal((await fx.get(url)).statusCode, 200, url);
  });
});

test("the batch route is not captured by the :id route, and /v1/markets/freshness is not read as market 'freshness'", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store }, async (fx) => {
    await seed(fx, [{ deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(note(0, 1)) }] }]);
    const batch = await fx.get(BATCH([1]));
    assert.equal(batch.statusCode, 200);
    assert.ok("items" in batch.json() && !("windows" in batch.json()));
    // Without ids it is still the batch route (400 for its query), not a market route.
    assert.equal((await fx.get("/v1/markets/freshness")).json().code, "INVALID_REQUEST");
    // The single route keeps working next to it.
    const single = await fx.get(ROUTE(1));
    assert.equal(single.statusCode, 200);
    assert.ok(Array.isArray(single.json().windows));
    // Neither route owns the other's path.
    assert.equal((await fx.get("/v1/markets/freshness/freshness")).statusCode, 400);
  });
});

test("the batch contract is a public GET with its own query, with no deployment query and the limits in its description", () => {
  const contract = apiContracts.find((c) => c.path === "/v1/markets/freshness")!;
  assert.ok(contract);
  assert.equal(contract.method, "GET");
  assert.match(contract.access, /^public/);
  assert.deepEqual(Object.keys(contract.query.shape).sort(), ["ids", "windows"]);
  assert.deepEqual(Object.keys(contract.params.shape), []);
  for (const pattern of [/reported by forecasters/i, /20/, /4 or 10/, /5 notes/, /UNAVAILABLE/, /NOT_FOUND/, /no-store/])
    assert.match(contract.description ?? "", pattern);
  assert.deepEqual(FreshnessBatchQuery.parse({ ids: "1,2" }), { ids: ["1", "2"], windows: 4 });
});

test("a batch response is a public, cacheable 200, and any other status is no-store", async () => {
  await withFixture({}, async (fx) => {
    const ok = await fx.get(BATCH([1]));
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers["cache-control"], "public, max-age=60");
    assert.equal((await fx.get(BATCH("x"))).headers["cache-control"], "no-store");
  });
});

test("the batch asks for the latest windows it reads: 2 rows per deadline, 4 by default and 10 on request", async () => {
  const counted: { store?: ReturnType<typeof countingStore> } = {};
  await withFixture({ wrapStore: (s) => (counted.store = countingStore(s)).store }, async (fx) => {
    await seed(fx, [{ deadlineIn: closed(1) }]);
    const store = counted.store!;
    await readBatch(fx, [1]);
    // The call's one time is passed as the cutoff: the pinned database clock.
    assert.deepEqual(store.lastArgs.latestClosedWindows, ["1", 8, new Date(ORIGIN * 1000)]);
    await readBatch(fx, [1], "&windows=10");
    assert.deepEqual(store.lastArgs.latestClosedWindows, ["1", 20, new Date(ORIGIN * 1000)]);
  });
});

test("a market answered once, then unanswered for three closed deadlines, reads STALE with windows 4 (3 windows could only show NONE)", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store }, async (fx) => {
    await seed(fx, [
      { deadlineIn: closed(4), answers: [{ who: 0, hash: content.put(note(0, 4, { changed: ["https://example.com/a"] })) }] },
      { deadlineIn: closed(3) },
      { deadlineIn: closed(2) },
      { deadlineIn: closed(1) },
    ]);
    const body = await assertBatchParity(fx, content, [1], 4);
    const { freshness, consensusBps } = freshnessOf(body.items[0]!);
    assert.equal(freshness.windowsBehind, 3);
    assert.equal(freshness.level, "STALE");
    assert.equal(freshness.lastAnsweredWindow, at(4));
    // The latest closed window that has an answer is the oldest of the four.
    assert.ok(consensusBps !== null);
    // Three windows could not show it: the answered window is out of reach.
    const three = await getMarketFreshness(injectClient(fx, content), "1", {
      asOf: freshness.asOf,
      windows: 3,
      notesPerWindow: 5,
    });
    assert.equal(three.level, "NONE");
  });
});

test("a deadline with a daily and a pre-close window pools its 5 notes as the client does, through the batch route", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store }, async (fx) => {
    const forecasters = [0, 1, 2, 3];
    const daily = "https://example.com/daily";
    await seed(fx, [
      {
        deadlineIn: closed(1),
        horizon: 0,
        answers: forecasters.map((who) => ({
          who,
          hash: content.put(note(who, 1, { horizon: 0, changed: [daily] })),
        })),
      },
      {
        deadlineIn: closed(1),
        horizon: 1,
        answers: forecasters.map((who) => ({
          who,
          hash: content.put(note(who, 1, { horizon: 1, kind: "carry_forward" })),
        })),
      },
    ]);
    const body = await assertBatchParity(fx, content, [1], 4);
    // Daily notes are analyses and pre-close notes carry forward, so only a daily-first pool gives 4 and 1.
    assert.deepEqual(freshnessOf(body.items[0]!).freshness.latestWindow, {
      answers: 8,
      analysed: 4,
      carried: 1,
      noNote: 0,
      unfetched: 3,
    });
    // The first 4 of the daily window and the first of the pre-close window: a per-window limit would read 8.
    assert.equal(content.counts.reads, 5);
  });
});

test("consensusBps is the latest answered window's: older than a silent window, the pre-close window's on a shared deadline, null with no answer", async () => {
  await withFixture({ markets: [1, 2, 3] }, async (fx) => {
    await seed(fx, [
      // Market 1: answered at k=3 (daily and pre-close, different answers), silent at k=2 and k=1.
      { marketId: 1, deadlineIn: closed(3), horizon: 0, answers: [{ who: 0 }, { who: 1 }] },
      { marketId: 1, deadlineIn: closed(3), horizon: 1, answers: [{ who: 2 }, { who: 3 }] },
      { marketId: 1, deadlineIn: closed(2) },
      { marketId: 1, deadlineIn: closed(1) },
      // Market 2: answered at k=2 and k=1; the later one counts.
      { marketId: 2, deadlineIn: closed(2), answers: [{ who: 0 }] },
      { marketId: 2, deadlineIn: closed(1), answers: [{ who: 4 }] },
      // Market 3: silent.
      { marketId: 3, deadlineIn: closed(1) },
    ]);
    const { body } = await readBatch(fx, [1, 2, 3]);
    const consensus = async (id: number) =>
      (await fx.get(`/v1/markets/${id}/consensus?limit=100`)).json().items as {
        scheduledAt: number;
        horizon: 0 | 1;
        probabilityBps: number | null;
      }[];
    const one = (await consensus(1)).find((c) => c.scheduledAt === at(3) && c.horizon === 1)!;
    const oneDaily = (await consensus(1)).find((c) => c.scheduledAt === at(3) && c.horizon === 0)!;
    assert.notEqual(one.probabilityBps, oneDaily.probabilityBps);
    assert.equal(freshnessOf(body.items[0]!).consensusBps, one.probabilityBps);
    assert.equal(
      freshnessOf(body.items[1]!).consensusBps,
      (await consensus(2)).find((c) => c.scheduledAt === at(1))!.probabilityBps,
    );
    assert.equal(freshnessOf(body.items[2]!).consensusBps, null);
  });
});

test("a batch costs 1 clock read and 11 queries per market at 4 windows, a repeat inside 30 s costs nothing, and after it 1 clock read and 2 queries per market", async () => {
  const content = memoryContent();
  const counted: { store?: ReturnType<typeof countingStore> } = {};
  const clock = { ms: 0 };
  await withFixture(
    {
      content: content.store,
      wrapStore: (s) => (counted.store = countingStore(s)).store,
      freshness: { clock: () => clock.ms },
      markets: [1, 2],
    },
    async (fx) => {
      const windows: SeedWindow[] = [];
      for (const marketId of [1, 2])
        for (let k = 6; k >= 1; k--)
          windows.push({
            marketId,
            deadlineIn: closed(k),
            answers: [0, 1, 2, 3, 4, 5].map((who) => ({
              who,
              hash: content.put(note(who, k, { marketId: String(marketId) })),
            })),
          });
      await seed(fx, windows);
      let marketLookups = 0;
      const market = fx.reader.market.bind(fx.reader);
      fx.reader.market = async (id: string) => (marketLookups++, market(id));
      const store = counted.store!;
      store.reset();
      content.reset();
      const cold = (await readBatch(fx, [1, 2])).body;
      // One clock read for the call; per market 1 (market) + 1 (latest windows) + 1 (answer rows) + 2 per window.
      assert.deepEqual(store.calls, {
        now: 1,
        latestClosedWindows: 2,
        closedAnswerRows: 2,
        answers: 8,
        creditStats: 8,
      });
      assert.equal(store.total() + marketLookups, 1 + 2 * 11);
      // 4 deadlines per market, the first 5 of the 6 answers each.
      assert.equal(content.counts.lookups, 40);
      assert.equal(content.counts.reads, 40);

      store.reset();
      content.reset();
      marketLookups = 0;
      clock.ms = 29_000;
      assert.deepEqual((await readBatch(fx, [1, 2])).body, cold);
      assert.equal(store.total() + marketLookups, 0);
      assert.equal(content.counts.lookups, 0);

      clock.ms = 31_000;
      assert.deepEqual((await readBatch(fx, [1, 2])).body, cold);
      assert.deepEqual(store.calls, { now: 1, latestClosedWindows: 2 });
      assert.equal(store.total() + marketLookups, 1 + 2 * 2);
      assert.equal(content.counts.lookups, 0);
    },
  );
});

test("the batch and the single route share the window and note caches", async () => {
  const content = memoryContent();
  const counted: { store?: ReturnType<typeof countingStore> } = {};
  const clock = { ms: 0 };
  await withFixture(
    {
      content: content.store,
      wrapStore: (s) => (counted.store = countingStore(s)).store,
      freshness: { clock: () => clock.ms },
      markets: [1, 2],
    },
    async (fx) => {
      for (const marketId of [1, 2]) {
        const windows: SeedWindow[] = [];
        for (let k = 8; k >= 1; k--)
          windows.push({
            marketId,
            deadlineIn: closed(k),
            answers: [0, 1, 2, 3, 4, 5, 6].map((who) => ({
              who,
              hash: content.put(note(who, k, { marketId: String(marketId) })),
            })),
          });
        await seed(fx, windows);
      }
      const store = counted.store!;

      // Market 1: the single route first (8 deadlines, the 7 answers of each read).
      store.reset();
      content.reset();
      await readRoute(fx, "?windows=8", 1);
      assert.equal(store.calls.answers, 8);
      assert.equal(content.counts.lookups, 56);
      // Then the batch: its 4 deadlines are among the 8, so it reads no answer rows, no consensus and no note.
      store.reset();
      content.reset();
      clock.ms = 31_000;
      await readBatch(fx, [1]);
      assert.equal(store.calls.closedAnswerRows, undefined, "the answer rows are already known");
      assert.equal(store.calls.answers, undefined, "the consensus is already known");
      assert.equal(store.calls.creditStats, undefined);
      assert.equal(content.counts.lookups, 0, "the note bytes are already known");

      // Market 2: the batch first (4 deadlines), then the single route reads only the other 4 deadlines' rows.
      store.reset();
      content.reset();
      await readBatch(fx, [2]);
      assert.equal(store.calls.answers, 4);
      assert.equal(content.counts.lookups, 20, "5 notes of the 7 in each of 4 deadlines");
      store.reset();
      content.reset();
      await readRoute(fx, "?windows=8", 2);
      assert.equal(store.calls.answers, 4, "only the deadlines the batch did not read");
      assert.equal((store.lastArgs.closedAnswerRows![0] as unknown[]).length, 4);
      // The single route reads 7 notes per deadline: 2 more for each of the 4 deadlines the batch
      // read, and all 7 for each of the other 4.
      assert.equal(content.counts.lookups, 4 * 2 + 4 * 7);
    },
  );
});

test("windows 4 and 10 on one market create two response cache entries and no more", async () => {
  await withFixture({}, async (fx) => {
    await seed(fx, [{ deadlineIn: closed(1), answers: [{ who: 0 }] }]);
    const reader = createFreshnessReader({
      store: fx.store,
      reader: fx.reader,
      content: { getUpTo: async () => null },
      deployment: { markets: MARKETS },
    });
    for (const windows of [4, 10, 4, 10] as const) await reader.batch(["1"], windows);
    assert.equal(reader.stats().responses.entries, 2);
    // An unknown market, as an item, creates no entry.
    assert.deepEqual((await reader.batch(["77"], 4)).items, [{ marketId: "77", error: "NOT_FOUND" }]);
    assert.equal(reader.stats().responses.entries, 2);
    // The single route's entry is a third, keyed by the market alone, whatever its windows.
    for (const windows of [1, 30, 60]) await reader.single("1", windows);
    assert.equal(reader.stats().responses.entries, 3);
  });
});

test("two simultaneous identical batch calls share one computation", async () => {
  const counted: { store?: ReturnType<typeof countingStore> } = {};
  await withFixture({ wrapStore: (s) => (counted.store = countingStore(s)).store, markets: [1, 2] }, async (fx) => {
    await seed(fx, [{ marketId: 1, deadlineIn: closed(1), answers: [{ who: 0 }] }]);
    counted.store!.reset();
    const [a, b] = await Promise.all([fx.get(BATCH([1, 2])), fx.get(BATCH([1, 2]))]);
    assert.equal(a.statusCode, 200);
    assert.deepEqual(a.json(), b.json());
    assert.equal(counted.store!.calls.now, 1, "one clock read for the shared computation");
    assert.equal(counted.store!.calls.latestClosedWindows, 2, "one read per market, not two");
  });
});

test("a batch of 20 markets at the default reads at most 400 notes, and at 10 windows at most 1,000 (counting the content store)", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store, markets: ids20 }, async (fx) => {
    const windows: SeedWindow[] = [];
    for (const marketId of ids20)
      for (let k = 10; k >= 1; k--)
        windows.push({
          marketId,
          deadlineIn: closed(k),
          answers: [0, 1, 2, 3, 4].map((who) => ({
            who,
            hash: content.put(note(who, k, { marketId: String(marketId) })),
          })),
        });
    await seed(fx, windows);
    const fresh = () =>
      createFreshnessReader({
        store: fx.store,
        reader: fx.reader,
        content: content.store,
        deployment: { markets: MARKETS },
      });
    const ids = ids20.map(String);
    content.reset();
    const four = await fresh().batch(ids, 4);
    assert.equal(four.items.length, 20);
    assert.equal(content.counts.reads, 400);
    assert.equal(content.counts.lookups, 400);
    content.reset();
    const ten = await fresh().batch(ids, 10);
    assert.equal(content.counts.reads, 1000);
    assert.equal(content.counts.lookups, 1000);
    assert.ok(ten.items.every((i) => "freshness" in i && i.freshness.latestWindow.unfetched === 0));
  });
});

test("a batch call reads at most 8 MiB of notes in all, reports the answers beyond the budget as unfetched, and gives the same result cold, warm and with bare caches", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store, markets: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }, async (fx) => {
    // 4 deadlines x 5 forecasters x about 63 KB is about 1.2 MiB per market, 12 MiB for the ten.
    const fill = { items: 20, urlChars: 1300, noteChars: 500, summaryChars: 2000 };
    const windows: SeedWindow[] = [];
    for (let marketId = 1; marketId <= 10; marketId++)
      for (let k = 4; k >= 1; k--)
        windows.push({
          marketId,
          deadlineIn: closed(k),
          answers: [0, 1, 2, 3, 4].map((who) => {
            const bytes = note(who, k, { marketId: String(marketId), fill });
            assert.ok(bytes.length <= 65_536 && bytes.length > 60_000, "note size " + bytes.length);
            return { who, hash: content.put(bytes) };
          }),
        });
    await seed(fx, windows);
    const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    content.reset();
    const cold = (await readBatch(fx, ids)).body;
    assert.ok(content.counts.bytesRead <= 8 * MIB, "read " + content.counts.bytesRead);
    assert.ok(content.counts.bytesRead > 8 * MIB - 65_536, "the budget is used up to one note: " + content.counts.bytesRead);
    const items = cold.items.map(freshnessOf);
    const unfetched = items.reduce((sum, i) => sum + i.freshness.latestWindow.unfetched, 0);
    assert.ok(unfetched > 0, "later markets are cut");
    // Markets are read in request order: the first is whole, the last is cut.
    assert.equal(items[0]!.freshness.latestWindow.unfetched, 0);
    assert.ok(items.at(-1)!.freshness.latestWindow.unfetched > 0);

    // Warm, inside the response cache: the cached markets count their notes against the budget, so the result is the same.
    content.reset();
    const warm = (await readBatch(fx, ids)).body;
    assert.deepEqual(warm, cold);
    assert.ok(content.counts.bytesRead <= 8 * MIB);

    // A note cache that holds almost nothing and no response cache: the same result again.
    const bare = createFreshnessReader(
      { store: fx.store, reader: fx.reader, content: content.store, deployment: { markets: MARKETS } },
      { limits: { noteMaxBytes: 1, responseMaxEntries: 0 } },
    );
    content.reset();
    assert.deepEqual(await bare.batch(ids.map(String), 4), cold);
    assert.ok(content.counts.bytesRead <= 8 * MIB);

    // The same markets in another order: the budget belongs to the call, in order, so the cut moves.
    const reversed = (await readBatch(fx, [...ids].reverse())).body.items.map(freshnessOf);
    assert.equal(reversed[0]!.freshness.latestWindow.unfetched, 0);
    assert.ok(reversed.at(-1)!.freshness.latestWindow.unfetched > 0);
  });
});

test("a market cached with no note bytes counted is computed again when the batch budget is used up, so the call gives the same counts cold and warm", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store, markets: [1, 2] }, async (fx) => {
    const bytes = note(0, 1, { marketId: "1" });
    await seed(fx, [
      // Market 1's one note takes the whole budget; market 2's one answer names a note that is not stored.
      { marketId: 1, deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(bytes) }] },
      { marketId: 2, deadlineIn: closed(1), answers: [{ who: 0, hash: "0x" + "ee".repeat(32) }] },
    ]);
    const make = () =>
      createFreshnessReader(
        { store: fx.store, reader: fx.reader, content: content.store, deployment: { markets: MARKETS } },
        { limits: { batchNoteBudgetBytes: bytes.length } },
      );
    const cold = await make().batch(["1", "2"], 4);
    // Cold, the budget is gone when market 2 is read, so its note is not fetched.
    assert.equal(freshnessOf(cold.items[1]!).freshness.latestWindow.unfetched, 1);
    assert.equal(freshnessOf(cold.items[1]!).freshness.latestWindow.noNote, 0);

    // Market 2 alone leaves a cached result that used no bytes; the same call then gives the cold result.
    const reader = make();
    await reader.batch(["2"], 4);
    assert.equal(reader.stats().responses.entries, 1);
    assert.deepEqual(await reader.batch(["1", "2"], 4), cold);
  });
});

test("a market cached with exactly the bytes left is computed again, so a note after the last byte is unfetched cold and warm alike", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store, markets: [1, 2] }, async (fx) => {
    const first = note(0, 1, { marketId: "1" });
    const second = note(0, 1, { marketId: "2" });
    await seed(fx, [
      { marketId: 1, deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(first) }] },
      // Market 2: a stored note that takes the last byte, then an answer whose object is not stored.
      // Submission ids are random UUIDs, so the two answers sit in the deadline's two windows: the
      // daily window is read first, whatever the ids, then the pre-close one.
      { marketId: 2, deadlineIn: closed(1), answers: [{ who: 0, hash: content.put(second) }] },
      {
        marketId: 2,
        deadlineIn: closed(1),
        horizon: 1,
        answers: [{ who: 1, hash: "0x" + "ee".repeat(32) }],
      },
    ]);
    const make = () =>
      createFreshnessReader(
        { store: fx.store, reader: fx.reader, content: content.store, deployment: { markets: MARKETS } },
        { limits: { batchNoteBudgetBytes: first.length + second.length } },
      );
    const cold = await make().batch(["1", "2"], 4);
    // Cold, market 1 leaves exactly market 2's note: the next answer has no budget, so it is unfetched.
    assert.equal(freshnessOf(cold.items[1]!).freshness.latestWindow.unfetched, 1);
    assert.equal(freshnessOf(cold.items[1]!).freshness.latestWindow.noNote, 0);

    // Market 2 alone fits the budget with room, so it is cached with exactly the bytes market 1 leaves.
    const reader = make();
    await reader.batch(["2"], 4);
    assert.equal(reader.stats().responses.entries, 1);
    assert.deepEqual(await reader.batch(["1", "2"], 4), cold);
  });
});

test("every market of a batch is computed as of the call's one time: a window that closes after it is not read, so lastAnsweredWindow is never later than asOf", async () => {
  const content = memoryContent();
  const counted: { store?: ReturnType<typeof countingStore> } = {};
  // The call's time is read earlier than the database clock the closed-window query uses: the same
  // as a deadline that passes while an earlier market of the call is computing.
  const asOf = ORIGIN - 3 * DAY;
  await withFixture(
    {
      content: content.store,
      markets: [1, 2],
      wrapStore: (s) => {
        counted.store = countingStore(s);
        return new Proxy(counted.store.store, {
          get: (target, name, receiver) =>
            name === "now" ? async () => new Date(asOf * 1000) : Reflect.get(target, name, receiver),
        });
      },
    },
    async (fx) => {
      const windows: SeedWindow[] = [];
      for (const marketId of [1, 2])
        for (const k of [5, 1])
          windows.push({
            marketId,
            deadlineIn: closed(k),
            answers: [{ who: 0, hash: content.put(note(0, k, { marketId: String(marketId) })) }],
          });
      await seed(fx, windows);
      const { body } = await readBatch(fx, [1, 2]);
      for (const item of body.items) {
        const { freshness } = freshnessOf(item);
        assert.equal(freshness.asOf, asOf);
        // Only the window of day -5 closed by asOf: the one of day -1 is not read.
        assert.equal(freshness.lastAnsweredWindow, at(5), "market " + item.marketId);
        assert.ok(freshness.lastAnsweredWindow! <= freshness.asOf);
      }
      const [, , cutoff] = counted.store!.lastArgs.latestClosedWindows!;
      assert.equal((cutoff as Date).getTime(), asOf * 1000);
    },
  );
});

test("a batch call counts the notes read by a failed wave: the failed market is UNAVAILABLE and the call still reads at most 8 MiB in all", async () => {
  const content = memoryContent();
  await withFixture({ content: content.store, markets: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }, async (fx) => {
    const fill = { items: 20, urlChars: 1300, noteChars: 500, summaryChars: 2000 };
    const windows: SeedWindow[] = [];
    let failing = "";
    for (let marketId = 1; marketId <= 10; marketId++)
      for (let k = 4; k >= 1; k--)
        windows.push({
          marketId,
          deadlineIn: closed(k),
          answers: [0, 1, 2, 3, 4].map((who) => {
            const bytes = note(who, k, { marketId: String(marketId), fill });
            assert.ok(bytes.length <= 65_536 && bytes.length > 60_000, "note size " + bytes.length);
            const hash = content.put(bytes);
            // Market 1's newest deadline holds the first 5 notes of its first wave of 8 reads.
            if (marketId === 1 && k === 1 && who === 0) failing = hash;
            return { who, hash };
          }),
        });
    await seed(fx, windows);
    assert.notEqual(failing, "");
    content.control.failWith = new Error("the content store is unreachable");
    content.control.failFor = new Set([failing]);
    const reader = createFreshnessReader({
      store: fx.store,
      reader: fx.reader,
      content: content.store,
      deployment: { markets: MARKETS },
    });
    content.reset();
    const { items } = await reader.batch(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(String),
      4,
    );
    assert.deepEqual(items[0], { marketId: "1", error: "UNAVAILABLE" });
    // The 7 notes of the failed wave were read and counted, so the others get what is left of the budget.
    assert.ok(content.counts.bytesRead <= 8 * MIB, "read " + content.counts.bytesRead);
    assert.ok(
      content.counts.bytesRead > 8 * MIB - 65_536,
      "the budget is used up to one note: " + content.counts.bytesRead,
    );
    // The markets after the failed one are read in order and the later ones are cut by the budget.
    const rest = items.slice(1).map(freshnessOf);
    assert.equal(rest[0]!.freshness.latestWindow.unfetched, 0);
    assert.ok(rest.at(-1)!.freshness.latestWindow.unfetched > 0);
  });
});

test("the batch and the single route share the global limit of 2 cold computations, and a warm batch never waits", async () => {
  let gate!: ReturnType<typeof gated<ForecastFixture["store"]>>;
  await withFixture(
    {
      markets: [1, 2],
      freshness: { limits: { coldConcurrency: 1, coldQueue: 0 } },
      wrapStore: (s) => (gate = gated(s)).store,
    },
    async (fx) => {
      // The single route holds the only slot, so a cold batch call is refused at once, as a whole.
      const first = fx.get(ROUTE(1));
      await gate.reached(1);
      const refused = await fx.get(BATCH([2]));
      assert.equal(refused.statusCode, 503);
      assert.equal(refused.json().code, "CONTENT_UNAVAILABLE");
      assert.equal(refused.json().retryable, true);
      assert.equal(refused.headers["retry-after"], "1");
      assert.equal(refused.headers["cache-control"], "no-store");
      gate.release();
      assert.equal((await first).statusCode, 200);
      // Nothing was cached for the refused call.
      assert.equal((await fx.get(BATCH([2]))).statusCode, 200);
    },
  );
  // The other way round: a batch call holds the slot and the single route is refused.
  await withFixture(
    {
      markets: [1, 2],
      freshness: { limits: { coldConcurrency: 1, coldQueue: 0 } },
      wrapStore: (s) => (gate = gated(s)).store,
    },
    async (fx) => {
      const first = fx.get(BATCH([1]));
      await gate.reached(1);
      const refused = await fx.get(ROUTE(2));
      assert.equal(refused.statusCode, 503);
      assert.equal(refused.json().retryable, true);
      gate.release();
      assert.equal((await first).statusCode, 200);
    },
  );
  // A batch call whose markets are all cached needs no slot.
  await withFixture({ markets: [1, 2] }, async (fx) => {
    const reader = createFreshnessReader({
      store: fx.store,
      reader: fx.reader,
      content: { getUpTo: async () => null },
      deployment: { markets: MARKETS },
    });
    await reader.batch(["1", "2"], 4);
    reader.limits.coldConcurrency = 0;
    reader.limits.coldQueue = 0;
    assert.equal((await reader.batch(["1", "2"], 4)).items.length, 2);
    await assert.rejects(
      reader.batch(["1", "2"], 10),
      (e: unknown) => e instanceof IdentityError && e.status === 503 && e.retryable === true,
    );
  });
});
