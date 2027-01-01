import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_API_BASE, resolveApiBase } from "../apps/web/lib/api/config.ts";
import {
  FETCH_TIMEOUT_MS,
  MAX_BODY_BYTES,
  MAX_WINDOW_PAGES,
  ReaderError,
  getContentJson,
  getFreshness,
  getFreshnessBatch,
  getMarket,
  isMarketId,
  listForecastWindows,
  listForecasts,
  listMarkets,
  pageOf,
} from "../apps/web/lib/api/reader.ts";
import { reasoningOf, toWindowViews } from "../apps/web/lib/api/to-view.ts";
import { FORECAST_NOTE_MAX_BYTES, FORECAST_NOTE_MAX_SUMMARY_CHARS, FORECAST_NOTE_SCHEMA, parseForecastNote } from "../packages/schemas/src/index.ts";

// The browser reader is tested with a stub fetch: no network, no API.

type Call = { url: string; init: RequestInit | undefined };
const realFetch = globalThis.fetch;
let calls: Call[] = [];
function stubFetch(handler: (call: Call) => Response | Promise<Response>): void {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = realFetch;
  mock.timers.reset();
  calls = [];
});
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
async function rejection(promise: Promise<unknown>): Promise<ReaderError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ReaderError, `a ReaderError, got ${String(error)}`);
    return error;
  }
  assert.fail("the call should have been rejected");
}

const view = {
  asOf: 1_800_000_000,
  lastAnsweredWindow: 1_799_990_400,
  ageSeconds: 9600,
  windowsBehind: 0,
  level: "CURRENT",
  analysedAt: 1_799_990_400,
  evidenceChangedAt: 1_799_990_000,
  latestWindow: { answers: 3, analysed: 2, carried: 1, noNote: 0, unfetched: 0 },
};
const windowOf = (patch: Record<string, unknown> = {}) => ({
  scheduledAt: 1_799_990_400,
  answers: 3,
  analysed: 2,
  carried: 1,
  noNote: 0,
  unfetched: 0,
  evidence: [],
  firstChecked: 0,
  consensusBps: 6200,
  evidenceOmitted: 0,
  ...patch,
});
const freshnessBody = (marketId = "7", windows = [windowOf()]) => ({ ...view, marketId, windows });
const marketBody = {
  market: {
    marketId: "7",
    creator: "0x" + "11".repeat(20),
    class: "A",
    state: "OPEN",
    templateId: "0x" + "22".repeat(32),
    specHash: "0x" + "33".repeat(32),
    specUri: "blink://content/spec",
    replay: false,
    openAt: 1_799_000_000,
    closeAt: 1_801_000_000,
    proposalDeadline: 1_801_100_000,
    hardDeadline: 1_801_200_000,
    maxPairs: "1000",
    mintedPairs: "0",
    escrowMicros: "0",
    feePoolMicros: "0",
    finalOutcome: null,
    feesDistributed: false,
    creationChallenged: false,
  },
  spec: { ok: false, error: "SPEC_UNAVAILABLE" },
};
const index = { headBlock: 10, indexedBlock: 10, lagSeconds: 0, stale: false };

// ---- config ----

test("the default base is https://api.blinkmarket.xyz and NEXT_PUBLIC_BLINK_API_URL replaces it", () => {
  assert.equal(DEFAULT_API_BASE, "https://api.blinkmarket.xyz");
  assert.equal(resolveApiBase(undefined), "https://api.blinkmarket.xyz");
  assert.equal(resolveApiBase(""), "https://api.blinkmarket.xyz");
  assert.equal(resolveApiBase("https://api.example.test"), "https://api.example.test");
  assert.equal(resolveApiBase("https://api.example.test/"), "https://api.example.test");
  assert.equal(resolveApiBase("http://localhost:8080"), "http://localhost:8080");
  assert.equal(resolveApiBase("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(resolveApiBase("http://[::1]:8080"), "http://[::1]:8080");
  // The module reads the variable once, at import: a fresh process sees each value.
  const base = (env: Record<string, string>) =>
    execFileSync(
      process.execPath,
      ["--import", "tsx", "-e", 'import("./apps/web/lib/api/config.ts").then((m) => process.stdout.write(m.API_BASE))'],
      { env: { ...process.env, NEXT_PUBLIC_BLINK_API_URL: "", ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  assert.equal(base({}), "https://api.blinkmarket.xyz");
  assert.equal(base({ NEXT_PUBLIC_BLINK_API_URL: "https://api.example.test" }), "https://api.example.test");
  assert.throws(() => base({ NEXT_PUBLIC_BLINK_API_URL: "http://api.example.test" }));
});

test("a base that is not an origin, or is http and not loopback, throws", () => {
  for (const bad of [
    "api.example.test",
    "//api.example.test",
    "https://api.example.test/v1",
    "https://api.example.test/?a=1",
    "https://api.example.test/#x",
    "https://user:pass@api.example.test",
    "http://api.example.test",
    "http://localhost.example.test",
    "ftp://api.example.test",
    "javascript:alert(1)",
    "https://",
    "not a url",
  ])
    assert.throws(() => resolveApiBase(bad), Error, bad);
});

// ---- requests ----

test("a request is a GET with no custom header, credentials omit and redirect error", async () => {
  stubFetch(() => json(freshnessBody()));
  await getFreshness("7");
  assert.equal(calls.length, 1);
  const { url, init } = calls[0]!;
  assert.equal(url, "https://api.blinkmarket.xyz/v1/markets/7/freshness");
  assert.equal(init?.method, "GET");
  assert.equal(init?.credentials, "omit");
  assert.equal(init?.redirect, "error");
  // No custom header (a custom header would make the request preflighted) and the default cache mode,
  // so the browser honours the response's max-age.
  assert.equal(init?.headers, undefined);
  assert.equal(init?.cache, undefined);
  assert.equal(init?.body, undefined);
  assert.ok(init?.signal instanceof AbortSignal);
});

test("the four reads use their routes and query strings", async () => {
  stubFetch((call) =>
    json(
      call.url.includes("/freshness?ids=")
        ? { items: [] }
        : call.url.includes("/freshness")
          ? freshnessBody()
          : call.url.includes("/v1/markets/")
            ? { ...marketBody, proposal: null, index }
            : { items: [], next: null, index },
    ),
  );
  await listMarkets();
  await listMarkets({ limit: 100 });
  await listMarkets({ limit: 20, after: "a b" });
  await listMarkets({ order: "desc", limit: 3 });
  await listMarkets({ order: "desc", limit: 100, after: "151" });
  await getMarket("7");
  await getFreshness("7", { windows: 10 });
  await getFreshnessBatch(["3", "4"]);
  await getFreshnessBatch(["3"], { windows: 10 });
  assert.deepEqual(
    calls.map((c) => c.url),
    [
      "https://api.blinkmarket.xyz/v1/markets",
      "https://api.blinkmarket.xyz/v1/markets?limit=100",
      "https://api.blinkmarket.xyz/v1/markets?limit=20&after=a%20b",
      "https://api.blinkmarket.xyz/v1/markets?order=desc&limit=3",
      "https://api.blinkmarket.xyz/v1/markets?order=desc&limit=100&after=151",
      "https://api.blinkmarket.xyz/v1/markets/7",
      "https://api.blinkmarket.xyz/v1/markets/7/freshness?windows=10",
      "https://api.blinkmarket.xyz/v1/markets/freshness?ids=3%2C4",
      "https://api.blinkmarket.xyz/v1/markets/freshness?ids=3&windows=10",
    ],
  );
});

test("an id that is not a positive integer makes no request", async () => {
  stubFetch(() => json(freshnessBody()));
  const huge = "9".repeat(79);
  const limit = 2n ** 256n;
  // 2^256 has 78 digits but is not below 2^256; the 78-digit 9s are larger still.
  for (const id of ["", "0", "01", "-1", "1.5", "1e3", " 7", "7 ", "7/../8", "7?x=1", "7#", "abc", "٣", huge, "9".repeat(78), String(limit)]) {
    assert.equal(isMarketId(id), false, JSON.stringify(id));
    assert.equal((await rejection(getMarket(id))).kind, "NOT_FOUND", JSON.stringify(id));
    assert.equal((await rejection(getFreshness(id))).kind, "NOT_FOUND", JSON.stringify(id));
  }
  assert.equal(isMarketId("1"), true);
  assert.equal(isMarketId(String(limit - 1n)), true, "2^256 - 1 is the largest market id");
  assert.equal(isMarketId(String(limit)), false, "2^256 is not a market id");
  await assert.rejects(getFreshnessBatch(["1", String(limit)]), RangeError);
  await assert.rejects(getFreshnessBatch([String(limit)]), RangeError);
  // The batch refuses an empty list, more than 20 ids, a duplicate and a malformed id, and an unsupported window count.
  const ids = Array.from({ length: 21 }, (_, i) => String(i + 1));
  for (const bad of [[], ids, ["1", "1"], ["1", "x"], ["1", "0"]]) await assert.rejects(getFreshnessBatch(bad), RangeError);
  await assert.rejects(getFreshnessBatch(["1"], { windows: 5 as 4 }), RangeError);
  await assert.rejects(getFreshness("1", { windows: 0 }), RangeError);
  await assert.rejects(getFreshness("1", { windows: 61 }), RangeError);
  await assert.rejects(getFreshness("1", { windows: 1.5 }), RangeError);
  await assert.rejects(listMarkets({ limit: 101 }), RangeError);
  await assert.rejects(listMarkets({ limit: 0 }), RangeError);
  assert.equal(calls.length, 0, "no request was made");
  await getFreshnessBatch(ids.slice(0, 20)).catch(() => undefined);
  assert.equal(calls.length, 1, "20 ids are allowed");
  await getMarket(String(limit - 1n)).catch(() => undefined);
  assert.equal(calls.length, 2, "2^256 - 1 is sent");
});

test("the body of a 404, 429 or 5xx response is cancelled before the error is thrown", async () => {
  for (const [status, kind] of [
    [404, "NOT_FOUND"],
    [429, "RATE_LIMITED"],
    [500, "SERVER"],
    [400, "SERVER"],
  ] as const) {
    let cancelled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
      cancel() {
        cancelled += 1;
      },
    });
    stubFetch(() => new Response(body, { status }));
    assert.equal((await rejection(getMarket("7"))).kind, kind, String(status));
    assert.equal(cancelled, 1, `the ${status} body was cancelled`);
  }
});

// ---- responses ----

test("a valid body is returned parsed; a body that fails the schema is INVALID", async () => {
  stubFetch(() => json(freshnessBody("7", [windowOf(), windowOf({ scheduledAt: 1_800_076_800, consensusBps: null })])));
  const f = await getFreshness("7");
  assert.equal(f.marketId, "7");
  assert.equal(f.windows.length, 2);
  assert.equal(f.windows[1]!.consensusBps, null);

  stubFetch(() => json({ ...marketBody, proposal: null, index }));
  assert.equal((await getMarket("7")).market.marketId, "7");
  stubFetch(() => json({ items: [{ market: marketBody.market, spec: marketBody.spec }], next: null, index }));
  assert.equal((await listMarkets()).items.length, 1);
  stubFetch(() => json({ items: [{ marketId: "7", freshness: view, consensusBps: 6200 }, { marketId: "8", error: "NOT_FOUND" }] }));
  assert.equal((await getFreshnessBatch(["7", "8"])).items.length, 2);

  // A body the schema refuses: an unknown key, a wrong type, a missing key, malformed JSON, a non-object.
  for (const body of [
    JSON.stringify({ ...freshnessBody(), extra: 1 }),
    JSON.stringify({ ...freshnessBody(), level: "FRESH" }),
    JSON.stringify({ ...freshnessBody(), windows: undefined }),
    "{not json",
    "",
    "[]",
    "null",
  ]) {
    stubFetch(() => new Response(body, { status: 200 }));
    assert.equal((await rejection(getFreshness("7"))).kind, "INVALID", body);
  }
});

test("404 is NOT_FOUND, 429 is RATE_LIMITED with retryAfterSeconds, 503 is SERVER, a thrown fetch and an abort are UNREACHABLE", async () => {
  stubFetch(() => json({ error: "NOT_FOUND" }, { status: 404 }));
  assert.equal((await rejection(getMarket("7"))).kind, "NOT_FOUND");

  stubFetch(() => json({ error: "RATE_LIMITED" }, { status: 429, headers: { "retry-after": "17" } }));
  const limited = await rejection(getMarket("7"));
  assert.equal(limited.kind, "RATE_LIMITED");
  assert.equal(limited.retryAfterSeconds, 17);
  for (const header of [undefined, "", "soon", "-3", "1.5", "Wed, 21 Oct 2026 07:28:00 GMT"]) {
    stubFetch(() => json({}, { status: 429, ...(header === undefined ? {} : { headers: { "retry-after": header } }) }));
    const e = await rejection(getMarket("7"));
    assert.equal(e.kind, "RATE_LIMITED");
    assert.equal(e.retryAfterSeconds, undefined, String(header));
  }

  for (const status of [500, 502, 503, 504]) {
    stubFetch(() => json({}, { status }));
    assert.equal((await rejection(getMarket("7"))).kind, "SERVER", String(status));
  }
  // Any other status that is not a 2xx is a server problem for the reader's purposes.
  stubFetch(() => json({}, { status: 400 }));
  assert.equal((await rejection(getMarket("7"))).kind, "SERVER");

  stubFetch(() => {
    throw new TypeError("Failed to fetch");
  });
  assert.equal((await rejection(getMarket("7"))).kind, "UNREACHABLE");
  stubFetch(() => Promise.reject(new DOMException("aborted", "AbortError")));
  assert.equal((await rejection(getMarket("7"))).kind, "UNREACHABLE");

  // A connection that drops while the body is read is the same.
  stubFetch(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"a":'));
            controller.error(new TypeError("network error"));
          },
        }),
        { status: 200 },
      ),
  );
  assert.equal((await rejection(getMarket("7"))).kind, "UNREACHABLE");
});

test("a body over 1 MiB is refused unparsed", async () => {
  assert.equal(MAX_BODY_BYTES, 1024 * 1024);
  // Declared too large: no byte of the body is read; the stream is cancelled.
  let pulls = 0;
  let declaredCancelled = false;
  stubFetch(
    () =>
      new Response(
        new ReadableStream({
          pull() {
            // The stream asks for its first chunk when it is created; a reader would ask for more.
            pulls++;
          },
          cancel() {
            declaredCancelled = true;
          },
        }),
        { status: 200, headers: { "content-length": String(MAX_BODY_BYTES + 1) } },
      ),
  );
  assert.equal((await rejection(getFreshness("7"))).kind, "INVALID");
  assert.ok(pulls <= 1, "an oversized content-length is refused before reading");
  assert.equal(declaredCancelled, true, "the stream is cancelled");

  // Undeclared (chunked): reading stops once the limit is passed.
  let chunks = 0;
  let cancelled = false;
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  stubFetch(
    () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            chunks++;
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200 },
      ),
  );
  assert.equal((await rejection(getFreshness("7"))).kind, "INVALID");
  assert.ok(chunks <= MAX_BODY_BYTES / chunk.length + 3, `reading stopped early (${chunks} chunks)`);
  assert.equal(cancelled, true, "the stream is cancelled");

  // Exactly at the limit is read (and then fails the schema, not the size check).
  const padded = JSON.stringify(freshnessBody()).padEnd(MAX_BODY_BYTES, " ");
  stubFetch(() => new Response(padded, { status: 200 }));
  assert.equal((await getFreshness("7")).marketId, "7");
});

test("a request that takes over 10 s is aborted", async () => {
  assert.equal(FETCH_TIMEOUT_MS, 10_000);
  mock.timers.enable({ apis: ["setTimeout"] });
  stubFetch(
    (call) =>
      new Promise<Response>((_, reject) => {
        call.init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
  );
  const pending = rejection(getFreshness("7"));
  mock.timers.tick(FETCH_TIMEOUT_MS - 1);
  assert.equal(calls[0]!.init!.signal!.aborted, false);
  mock.timers.tick(1);
  assert.equal((await pending).kind, "UNREACHABLE");
  assert.equal(calls[0]!.init!.signal!.aborted, true);

  // The limit covers the body too: a body that never finishes is aborted.
  stubFetch(
    (call) =>
      new Response(
        new ReadableStream({
          start(controller) {
            call.init!.signal!.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
          },
        }),
        { status: 200 },
      ),
  );
  const slow = rejection(getFreshness("7"));
  await new Promise((resolve) => setImmediate(resolve));
  mock.timers.tick(FETCH_TIMEOUT_MS);
  assert.equal((await slow).kind, "UNREACHABLE");
});

// ---- to-view ----

test("to-view maps consensusBps to percent, evidenceOmitted to changesOmitted, unix times to ISO, and keeps keys unique for a daily and a pre-close window on one date", async () => {
  stubFetch(() =>
    json(
      freshnessBody("7", [
        windowOf({
          scheduledAt: Date.UTC(2026, 11, 8, 16, 0, 0) / 1000,
          answers: 4,
          analysed: 2,
          carried: 1,
          noNote: 1,
          unfetched: 0,
          firstChecked: 3,
          consensusBps: 6237,
          evidenceOmitted: 6,
          evidence: [
            { url: "https://example.com/a", since: Date.UTC(2026, 11, 7, 9, 0, 5) / 1000, observedAt: Date.UTC(2026, 11, 8, 15, 41, 0) / 1000, witnesses: 2 },
          ],
        }),
        // A pre-close window on the same UTC date as the daily one, with no answers.
        windowOf({
          scheduledAt: Date.UTC(2026, 11, 8, 23, 30, 0) / 1000,
          answers: 0,
          analysed: 0,
          carried: 0,
          consensusBps: null,
        }),
      ]),
    ),
  );
  const f = await getFreshness("7");
  const [daily, preClose] = toWindowViews(f);
  assert.ok(daily && preClose);
  assert.equal(daily.consensus, 62.37);
  assert.equal(preClose.consensus, null);
  assert.equal(daily.date, "2026-12-08");
  assert.equal(preClose.date, "2026-12-08");
  assert.notEqual(daily.key, preClose.key);
  assert.equal(daily.key, String(Date.UTC(2026, 11, 8, 16, 0, 0) / 1000));
  assert.equal(daily.forecasters, 4);
  assert.equal(daily.analysed, 2);
  assert.equal(daily.carried, 1);
  assert.equal(daily.noNote, 1);
  assert.equal(daily.unfetched, 0);
  assert.equal(daily.firstChecked, 3);
  assert.equal(daily.changesOmitted, 6);
  assert.equal(preClose.changesOmitted, 0);
  assert.deepEqual(daily.changes, [
    {
      source: "https://example.com/a",
      since: "2026-12-07T09:00:05Z",
      observedAt: "2026-12-08T15:41:00Z",
      witnesses: 2,
    },
  ]);
  // The order of the windows (oldest first) is kept, and an empty list maps to an empty list.
  assert.deepEqual(
    toWindowViews(f).map((w) => w.key),
    f.windows.map((w) => String(w.scheduledAt)),
  );
  assert.deepEqual(toWindowViews({ ...f, windows: [] }), []);
});

test("to-view keeps only https evidence urls and does not count a dropped url as omitted", () => {
  const t = Date.UTC(2026, 11, 8, 15, 41, 0) / 1000;
  const entry = (url: string) => ({ url, since: t - 3600, observedAt: t, witnesses: 1 });
  const f = freshnessBody("7", [
    windowOf({
      evidenceOmitted: 2,
      evidence: [
        entry("javascript:alert(1)"),
        entry("http://example.com/a"),
        entry("not a url"),
        entry("https://example.com/kept"),
      ],
    }),
  ]) as unknown as Parameters<typeof toWindowViews>[0];
  const [w] = toWindowViews(f);
  assert.ok(w);
  assert.deepEqual(
    w.changes.map((c) => c.source),
    ["https://example.com/kept"],
  );
  assert.equal(w.changesOmitted, 2, "changesOmitted stays the API's evidenceOmitted");
});

test("to-view never throws on an out-of-range unix time: a window with one is dropped, so is a change", () => {
  const t = Date.UTC(2026, 11, 8, 15, 41, 0) / 1000;
  const good = { url: "https://example.com/ok", since: t - 60, observedAt: t, witnesses: 1 };
  for (const huge of [1e12, 1e16, Number.MAX_SAFE_INTEGER]) {
    const f = freshnessBody("7", [
      windowOf({ scheduledAt: huge }),
      windowOf({
        scheduledAt: t,
        evidence: [good, { ...good, since: huge }, { ...good, observedAt: huge }],
      }),
    ]) as unknown as Parameters<typeof toWindowViews>[0];
    let views: ReturnType<typeof toWindowViews> = [];
    assert.doesNotThrow(() => {
      views = toWindowViews(f);
    }, `scheduledAt or time ${huge}`);
    assert.equal(views.length, 1, "the window with an unrepresentable scheduledAt is dropped");
    assert.equal(views[0]!.key, String(t));
    assert.deepEqual(
      views[0]!.changes.map((c) => c.source),
      ["https://example.com/ok"],
      "a change with an unrepresentable time is dropped",
    );
  }
});

// ---- forecasts and their notes ----

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const hex32 = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const forecastWindow = (n: number, patch: Record<string, unknown> = {}) => ({
  windowId: uuid(n),
  horizon: 1,
  horizonType: "PRE_CLOSE",
  scheduledAt: 1_798_000_000 + n,
  openAt: 1_797_990_000 + n,
  deadline: 1_798_000_000 + n,
  status: "CLOSED",
  root: null,
  rootAt: null,
  ...patch,
});
const forecast = (n: number, patch: Record<string, unknown> = {}) => ({
  submissionId: uuid(n),
  windowId: uuid(1),
  forecaster: "0x" + "ab".repeat(20),
  probabilityBps: 9300,
  contentHash: hex32(n),
  digest: hex32(n + 100),
  leaf: hex32(n + 200),
  signature: "0x" + "cd".repeat(65),
  verifiedBlock: 10,
  receivedAt: 1_798_000_000,
  withdrawnAt: null,
  ...patch,
});

test("listForecastWindows follows nextCursor page by page, and stops at the page limit", async () => {
  stubFetch((call) =>
    json(
      call.url.includes("cursor=")
        ? { items: [forecastWindow(2)], nextCursor: null }
        : { items: [forecastWindow(1)], nextCursor: "1798000001|PRE_CLOSE" },
    ),
  );
  const windows = await listForecastWindows("7");
  assert.deepEqual(windows.map((w) => w.windowId), [uuid(1), uuid(2)]);
  assert.deepEqual(calls.map((c) => c.url), [
    "https://api.blinkmarket.xyz/v1/markets/7/forecast-windows?limit=100",
    "https://api.blinkmarket.xyz/v1/markets/7/forecast-windows?limit=100&cursor=1798000001%7CPRE_CLOSE",
  ]);

  // A list that never ends is cut after MAX_WINDOW_PAGES requests.
  assert.equal(MAX_WINDOW_PAGES, 10);
  stubFetch(() => json({ items: [forecastWindow(1)], nextCursor: "again" }));
  assert.equal((await listForecastWindows("7")).length, 10);
  assert.equal(calls.length, 10);
});

test("listForecasts reads one page of one window and says whether there are more", async () => {
  stubFetch(() => json({ items: [forecast(1), forecast(2, { withdrawnAt: 1_798_000_001 })], nextCursor: uuid(2) }));
  const page = await listForecasts("7", uuid(1));
  assert.equal(page.items.length, 2);
  assert.equal(page.more, true);
  assert.deepEqual(calls.map((c) => c.url), [`https://api.blinkmarket.xyz/v1/markets/7/forecasts?limit=20&windowId=${uuid(1)}`]);
  stubFetch(() => json({ items: [], nextCursor: null }));
  assert.deepEqual(await listForecasts("7", uuid(1)), { items: [], more: false });
  stubFetch(() => json({ items: [], nextCursor: null }));
  for (const id of ["0", "abc"]) {
    assert.equal((await rejection(listForecastWindows(id))).kind, "NOT_FOUND");
    assert.equal((await rejection(listForecasts(id, uuid(1)))).kind, "NOT_FOUND");
  }
  assert.equal(calls.length, 0, "an id that is not a market id makes no request");
});

test("a page with an item the schema refuses, or of another shape, is INVALID", async () => {
  const item = { safeParse: (v: unknown) => (typeof v === "number" ? { success: true as const, data: v } : { success: false as const, error: "no" }) };
  const page = pageOf(item);
  assert.deepEqual(page.safeParse({ items: [1, 2], nextCursor: "a" }), { success: true, data: { items: [1, 2], nextCursor: "a" } });
  for (const bad of [null, [], "x", {}, { items: [1, "2"], nextCursor: null }, { items: {}, nextCursor: null }, { items: [] }, { items: [], nextCursor: 1 }, { items: [], nextCursor: null, extra: 1 }])
    assert.equal(page.safeParse(bad).success, false, JSON.stringify(bad));

  stubFetch(() => json({ items: [forecastWindow(1), forecastWindow(2, { status: "DONE" })], nextCursor: null }));
  assert.equal((await rejection(listForecastWindows("7"))).kind, "INVALID");
  stubFetch(() => json({ items: [forecast(1), forecast(2, { probabilityBps: 10_000 })], nextCursor: null }));
  assert.equal((await rejection(listForecasts("7", uuid(1)))).kind, "INVALID");
});

test("getContentJson reads the JSON behind a hash and refuses more than a note may hold", async () => {
  stubFetch(() => json({ a: 1 }));
  assert.deepEqual(await getContentJson(hex32(5)), { a: 1 });
  assert.deepEqual(calls.map((c) => c.url), [`https://api.blinkmarket.xyz/v1/content/${hex32(5)}`]);

  stubFetch(() => json({}));
  for (const bad of ["", "0x12", "latest", `${hex32(5)}/..`, "0x" + "g".repeat(64)])
    assert.equal((await rejection(getContentJson(bad))).kind, "NOT_FOUND", bad);
  assert.equal(calls.length, 0, "a text that is not a hash makes no request");

  const atLimit = JSON.stringify({ a: 1 }).padEnd(FORECAST_NOTE_MAX_BYTES, " ");
  stubFetch(() => new Response(atLimit, { status: 200 }));
  assert.deepEqual(await getContentJson(hex32(5)), { a: 1 });
  stubFetch(() => new Response(`${atLimit} `, { status: 200 }));
  assert.equal((await rejection(getContentJson(hex32(5)))).kind, "INVALID");
  stubFetch(() => new Response("{}", { status: 200, headers: { "content-length": String(FORECAST_NOTE_MAX_BYTES + 1) } }));
  assert.equal((await rejection(getContentJson(hex32(5)))).kind, "INVALID");
  stubFetch(() => new Response("not json", { status: 200 }));
  assert.equal((await rejection(getContentJson(hex32(5)))).kind, "INVALID");
  stubFetch(() => json({}, { status: 404 }));
  assert.equal((await rejection(getContentJson(hex32(5)))).kind, "NOT_FOUND");
});

// The shape the notes on the public API have: a number for the market, keys the strict note does not have, and keys it requires missing.
const subject = { marketId: "28", forecaster: "0xa729dc113d38e35d35f435e337a52f2edf89ab24", horizon: 1, scheduledAt: 1_798_316_111 };
const agentNote = (patch: Record<string, unknown> = {}) => ({
  schema: FORECAST_NOTE_SCHEMA,
  marketId: 28,
  forecaster: "0xa729DC113D38e35D35F435e337a52f2edf89AB24",
  wallet: "W2",
  horizon: 1,
  scheduledAt: 1_798_316_111,
  probabilityBps: 800,
  summary: "  Overnight readings are falling.\nNo rebound is forecast.  ",
  marketTitle: "Will the reading be at least 25 at close?",
  threshold: 25,
  liveValue: 22.9,
  tradeTheses: { takerThesis: "not shown" },
  ...patch,
});

test("reasoningOf reads the summary of a note as agents publish it, and of a strict note", () => {
  const bytes = new TextEncoder().encode(JSON.stringify(agentNote()));
  assert.equal(parseForecastNote(bytes).ok, false, "the strict parser refuses this shape, which is why the page has its own reader");
  assert.equal(reasoningOf(agentNote(), subject), "Overnight readings are falling.\nNo rebound is forecast.");

  const strict = {
    schema: FORECAST_NOTE_SCHEMA,
    kind: "analysis",
    marketId: "28",
    markets: "0x" + "11".repeat(20),
    forecaster: subject.forecaster,
    horizon: 1,
    scheduledAt: subject.scheduledAt,
    salt: hex32(1),
    checkedAt: subject.scheduledAt - 60,
    prior: null,
    summary: "A strict note.",
    evidence: [],
    detail: null,
  };
  assert.equal(parseForecastNote(new TextEncoder().encode(JSON.stringify(strict))).ok, true);
  assert.equal(reasoningOf(strict, subject), "A strict note.");
  assert.equal(reasoningOf(agentNote({ summary: " \n " }), subject), "", "an empty summary is a note with no reasoning");
});

test("reasoningOf counts a summary with no visible character as empty", () => {
  for (const summary of ["\u200b\u200b", "\u2060\u00ad", "\u0000\u0001", "\u200e \n\u200f", "\u0085\u180e"])
    assert.equal(reasoningOf(agentNote({ summary }), subject), "", JSON.stringify(summary));
  assert.equal(reasoningOf(agentNote({ summary: "\u200ba\u200b" }), subject), "\u200ba\u200b", "one visible character is a text");
});

test("reasoningOf refuses a note about another answer, or one that is not a note", () => {
  const refused: [string, unknown][] = [
    ["another market", agentNote({ marketId: 29 })],
    ["another market as a string", agentNote({ marketId: "29" })],
    ["a market that is not a safe integer", agentNote({ marketId: 28.5 })],
    ["no market", agentNote({ marketId: undefined })],
    ["another forecaster", agentNote({ forecaster: "0x" + "ab".repeat(20) })],
    ["no forecaster", agentNote({ forecaster: 5 })],
    ["another horizon", agentNote({ horizon: 0 })],
    ["a horizon as text", agentNote({ horizon: "1" })],
    ["another scheduledAt", agentNote({ scheduledAt: 1_798_316_112 })],
    ["another schema", agentNote({ schema: "blink.forecast-note/0.2" })],
    ["no summary", agentNote({ summary: undefined })],
    ["a summary that is not text", agentNote({ summary: ["a"] })],
    ["an array", [agentNote()]],
    ["null", null],
    ["text", "summary"],
  ];
  for (const [name, body] of refused) assert.equal(reasoningOf(body, subject), null, name);
});

test("reasoningOf cuts an over-long summary at the note's limit in code points", () => {
  const exact = "😀".repeat(FORECAST_NOTE_MAX_SUMMARY_CHARS);
  assert.equal(reasoningOf(agentNote({ summary: exact }), subject), exact);
  assert.equal(reasoningOf(agentNote({ summary: `${exact}tail` }), subject), `${exact}…`);
});

// ---- import guards ----

const READER_FILES = ["config.ts", "reader.ts", "to-agent.ts", "to-view.ts"].map((f) => join("apps/web/lib/api", f));

test("the reader files import nothing from @blink/client or viem", () => {
  assert.deepEqual(
    readdirSync("apps/web/lib/api").filter((f) => f.endsWith(".ts")).sort(),
    ["config.ts", "reader.ts", "to-agent.ts", "to-view.ts"],
  );
  for (const file of READER_FILES) {
    const source = readFileSync(file, "utf8");
    // Only the schemas package and the view modules may be imported.
    const imports = [...source.matchAll(/(?:from\s*|import\s*\(?|require\(\s*)["']([^"']+)["']/g)].map((m) => m[1]!);
    assert.ok(imports.length > 0 || file.endsWith("config.ts"), file);
    for (const spec of imports) {
      assert.doesNotMatch(spec, /^(@blink\/client|viem|ethers|wagmi)(\/|$)/, `${file}: ${spec}`);
      assert.match(spec, /^(@blink\/schemas|\.\/[\w-]+\.ts|\.\.\/\.\.\/content\/(market|agent)-view\.ts)$/, `${file}: ${spec}`);
    }
  }
});

test("@blink/schemas declares sideEffects false and its modules run no registration at load", () => {
  // The reader imports the package index; the flag lets the bundler drop the schema modules it does
  // not use (http.ts and its OpenAPI generator, for one). That is safe only while no module registers
  // anything or mutates shared state when it loads.
  const manifest = JSON.parse(readFileSync("packages/schemas/package.json", "utf8")) as { sideEffects?: unknown };
  assert.equal(manifest.sideEffects, false);
  for (const file of readdirSync("packages/schemas/src").filter((f) => f.endsWith(".ts"))) {
    const source = readFileSync(join("packages/schemas/src", file), "utf8");
    assert.doesNotMatch(source, /\.register\(|globalRegistry|\.meta\(|globalThis\./, file);
  }
});
