import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApi } from "../apps/api/src/server.js";
import { MAX_BODY_BYTES } from "../apps/web/lib/api/reader.ts";
import { createMarketReadService } from "../packages/application/src/market-read.js";
import {
  apiContracts,
  collateralOf,
  MARKET_SPEC_MAX_BYTES,
  presets,
  type ProtocolDeployment,
  type ProtocolMarket,
  type ProtocolVote,
} from "../packages/schemas/src/index.js";
import type { ContentStore, ProtocolReader } from "../packages/ports/src/index.js";
import { fakeProtocolReader } from "./helpers/protocol-reader.js";
import { readerContractState } from "./helpers/protocol-reader-contract.js";
import { address, hash, protocolManifest, readMarket, vaultManifest } from "./helpers/protocol-index.js";
import { fixture } from "./helpers/market-read.js";
import { UNIT_18, UNIT_6 } from "./helpers/units.ts";

const encode = (value: unknown) =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const SPEC = {
  schema: "blink.market-spec/0.2",
  title: "Fixture market",
  question: "Will the fixture happen?",
  class: "B",
  resolution: { yes: "It happened.", no: "It did not." },
  sources: ["https://example.com/fixture-only"],
};
const NOW = 1_000_000;

/** Spec bytes by market id: valid, invalid JSON, missing, and damaged (the store throws). */
function content(
  stored: Record<string, Uint8Array> = {
    [hash(1)]: encode(SPEC),
    [hash(2)]: encode("{not json"),
  },
): Pick<ContentStore, "get" | "getUpTo"> {
  const get: ContentStore["get"] = async (h) => {
    const bytes = stored[h];
    if (!bytes && h === hash(4)) throw new Error("CONTENT_DAMAGED");
    return bytes
      ? { object: { hash: h, size: bytes.length, mediaType: "application/json" }, bytes }
      : null;
  };
  return {
    get,
    async getUpTo(h, maxBytes) {
      const found = await get(h);
      return found && found.bytes.length > maxBytes ? { object: found.object, bytes: null } : found;
    },
  };
}
const markets = () =>
  [1, 2, 3, 4, 5].map((id) => readMarket(id, { state: id === 5 ? "FINAL" : "OPEN" })) as ProtocolMarket[];

function api(
  reader: ProtocolReader,
  options: Parameters<typeof buildApi>[0] = {},
  manifest: ProtocolDeployment = protocolManifest(),
  readDeployment: () => Promise<ProtocolDeployment | null> = async () => manifest,
  specs = content(),
) {
  return buildApi({
    services: [
      createMarketReadService({
        reader,
        content: specs,
        deployment: readDeployment,
        unit: collateralOf(manifest).unit,
        now: () => NOW,
        store: {
          async transaction() {
            return null;
          },
        },
      }),
    ],
    ...options,
  });
}
const parse = (path: string, body: unknown) => {
  const result = apiContracts
    .find((c) => c.method === "GET" && c.path === path)!
    .response.safeParse(body);
  assert.ok(result.success, path + ": " + JSON.stringify(result.error?.issues.slice(0, 3)) + JSON.stringify(body).slice(0, 300));
  return result.data as any;
};
const seeded = () => ({ ...readerContractState(), markets: markets() });

test("market with invalid spec bytes still listed with parse error", async () => {
  const app = api(fakeProtocolReader(seeded()));
  try {
    const list = await app.inject("/v1/markets?limit=10");
    assert.equal(list.statusCode, 200, list.body);
    const body = parse("/v1/markets", list.json());
    assert.deepEqual(
      body.items.map((i: any) => [i.market.marketId, i.spec.ok, i.spec.error ?? null]),
      [
        ["1", true, null],
        ["2", false, "INVALID_JSON"],
        ["3", false, "SPEC_UNAVAILABLE"], // never uploaded
        ["4", false, "SPEC_UNAVAILABLE"], // stored bytes are damaged
        ["5", false, "SPEC_UNAVAILABLE"],
      ],
    );
    assert.equal(body.index.stale, false);
    const detail = await app.inject("/v1/markets/2");
    assert.equal(parse("/v1/markets/:id", detail.json()).spec.error, "INVALID_JSON");
    assert.equal(parse("/v1/markets/:id", (await app.inject("/v1/markets/1")).json()).spec.ok, true);
    assert.equal((await app.inject("/v1/markets/99")).statusCode, 404);
    assert.equal(
      (await app.inject("/v1/markets?state=FINAL")).json().items.length,
      1,
    );
    assert.equal((await app.inject("/v1/markets?state=NOPE")).statusCode, 400);
  } finally {
    await app.close();
  }
});

test("the bytes of a spec too large to read are left alone, except by the route that serves them", async () => {
  const size = 4 * 1024 * 1024;
  const store = content({ [hash(1)]: encode(SPEC), [hash(2)]: Buffer.alloc(size, 0x61) });
  const whole: string[] = [];
  const specs: typeof store = {
    getUpTo: store.getUpTo,
    get: (h) => (whole.push(h), store.get(h)),
  };
  const app = api(fakeProtocolReader(seeded()), {}, protocolManifest(), undefined, specs);
  try {
    const error = `SPEC_TOO_LARGE: ${size} bytes, at most ${MARKET_SPEC_MAX_BYTES}`;
    const { items } = parse("/v1/markets", (await app.inject("/v1/markets?limit=10")).json());
    assert.deepEqual(items.slice(0, 2).map((i: any) => i.spec.error ?? null), [null, error]);
    assert.equal(parse("/v1/markets/:id", (await app.inject("/v1/markets/2")).json()).spec.error, error);
    assert.deepEqual(whole, [], "the list and the market read no object without a limit");
    assert.equal((await app.inject("/v1/markets/2/spec")).rawPayload.length, size);
    assert.deepEqual(whole, [hash(2)]);
  } finally {
    await app.close();
  }
});

/** SPEC with its one source URL padded until the document is `bytes` long. */
const specOfSize = (bytes: number) => {
  const url = SPEC.sources[0]!;
  const spec = encode({ ...SPEC, sources: [url + "a".repeat(bytes - encode(SPEC).length)] });
  assert.equal(spec.length, bytes);
  return spec;
};

test("a full page of markets fits the website's limit, whatever size their specs are", async () => {
  const ids = Array.from({ length: 100 }, (_, i) => i + 1);
  const page = async (sizeOf: (id: number) => number) => {
    const specs = content(Object.fromEntries(ids.map((id) => [hash(id), specOfSize(sizeOf(id))])));
    const state = { ...readerContractState(), markets: ids.map((id) => readMarket(id)) as ProtocolMarket[] };
    const app = api(fakeProtocolReader(state), {}, protocolManifest(), undefined, specs);
    try {
      const list = await app.inject("/v1/markets?limit=100");
      assert.equal(list.statusCode, 200);
      const size = list.rawPayload.length;
      assert.ok(size <= MAX_BODY_BYTES, `the page is ${size} bytes, over ${MAX_BODY_BYTES}`);
      const { items } = parse("/v1/markets", list.json());
      assert.equal(items.length, 100);
      return items;
    } finally {
      await app.close();
    }
  };
  // Two creators' specs of 600 KB: their markets stay in the list, and so does everybody else's spec.
  const mixed = await page((id) => (id <= 2 ? 600_000 : 500));
  assert.deepEqual(
    mixed.filter((i: any) => !i.spec.ok).map((i: any) => [i.market.marketId, i.spec.error]),
    ["1", "2"].map((id) => [id, `SPEC_TOO_LARGE: 600000 bytes, at most ${MARKET_SPEC_MAX_BYTES}`]),
  );
  // The largest page of readable specs there can be.
  const largest = await page(() => MARKET_SPEC_MAX_BYTES);
  assert.ok(largest.every((i: any) => i.spec.ok));
});

test("a specURI too long for the list is left out of it, and a full page of the largest markets fits the website's limit", async () => {
  const ids = Array.from({ length: 100 }, (_, i) => i + 1);
  const max = (2n ** 256n - 1n).toString();
  // The most an accepted URI takes in JSON, and one byte more: a control character is 6 bytes there, a quote 2.
  const kept = "\u0001".repeat(84) + '"' + "a".repeat(4);
  assert.equal(Buffer.byteLength(JSON.stringify(kept)), 512);
  const large = {
    maxPairs: max,
    mintedPairs: max,
    escrowMicros: max,
    feePoolMicros: max,
    state: "CANCELLED",
    finalOutcome: "INVALID",
  };
  const specs = content(Object.fromEntries(ids.map((id) => [hash(id), specOfSize(MARKET_SPEC_MAX_BYTES)])));
  /** Serves a page of markets with these URIs; answers the ids listed with a given one, and market 2 by itself. */
  const page = async (uriOf: (id: number) => string) => {
    const state = { ...readerContractState(), markets: ids.map((id) => readMarket(id, { ...large, specUri: uriOf(id) })) as ProtocolMarket[] };
    const app = api(fakeProtocolReader(state), {}, protocolManifest(), undefined, specs);
    try {
      const list = await app.inject("/v1/markets?limit=100");
      assert.equal(list.statusCode, 200);
      const size = list.rawPayload.length;
      assert.ok(size <= MAX_BODY_BYTES, `the page is ${size} bytes, over ${MAX_BODY_BYTES}`);
      const { items } = parse("/v1/markets", list.json());
      assert.ok(items.every((i: any) => i.spec.ok));
      const second = parse("/v1/markets/:id", (await app.inject("/v1/markets/2")).json());
      // Ids only: the difference between two whole lists is too large for the test runner to report.
      const withUri = (uri: string) => items.filter((i: any) => i.market.specUri === uri).map((i: any) => i.market.marketId);
      return { withUri, second };
    } finally {
      await app.close();
    }
  };
  // Every market has a long one: in full, they take the page over the limit.
  const long = await page(() => "x".repeat(2_000));
  assert.equal(long.withUri("").length, 100);
  // The size is in bytes: 200 of these characters take 602.
  const wide = "\u5e02".repeat(200);
  const uriOf = (id: number) => (id === 1 ? kept + "a" : id === 2 ? "x".repeat(22_000) : id === 3 ? wide : kept);
  const mixed = await page(uriOf);
  assert.deepEqual(mixed.withUri(""), ["1", "2", "3"]);
  assert.equal(mixed.withUri(kept).length, 97);
  // One market has it in full.
  assert.equal(mixed.second.market.specUri, uriOf(2));
});

test("spec route serves the exact stored bytes under the content security headers and carries index health in headers", async () => {
  const reader = fakeProtocolReader({
    ...seeded(),
    health: { headBlock: 9, indexedBlock: 7, lagSeconds: 12, stale: true },
  });
  const app = api(reader);
  const health = (r: { headers: Record<string, unknown> }) => ({
    stale: r.headers["blink-index-stale"],
    indexed: r.headers["blink-index-indexed-block"],
    head: r.headers["blink-index-head-block"],
    lag: r.headers["blink-index-lag-seconds"],
  });
  const stale = { stale: "true", indexed: "7", head: "9", lag: "12" };
  try {
    const ok = await app.inject("/v1/markets/1/spec");
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.rawPayload.toString(), JSON.stringify(SPEC));
    assert.match(String(ok.headers["content-type"]), /^application\/json/);
    assert.equal(ok.headers["x-content-type-options"], "nosniff");
    assert.equal(ok.headers["content-security-policy"], "sandbox");
    assert.equal(ok.headers["cache-control"], "no-cache");
    assert.deepEqual(health(ok), stale);
    const invalid = await app.inject("/v1/markets/2/spec");
    assert.equal(invalid.rawPayload.toString(), "{not json"); // the bytes, whatever they are
    for (const id of ["3", "4"]) {
      const missing = await app.inject(`/v1/markets/${id}/spec`);
      assert.equal(missing.statusCode, 503);
      assert.equal(missing.json().code, "SPEC_UNAVAILABLE");
      assert.deepEqual(health(missing), stale);
    }
    const unknown = await app.inject("/v1/markets/99/spec");
    assert.equal(unknown.statusCode, 404);
    assert.deepEqual(health(unknown), stale);
    reader.set({ health: { headBlock: 9, indexedBlock: 9, lagSeconds: 0, stale: false } });
    assert.equal(health(await app.inject("/v1/markets/1/spec")).stale, "false");
    const doc = (await app.inject("/openapi.json")).json();
    const responses = doc.paths["/v1/markets/{id}/spec"].get.responses;
    for (const status of ["200", "404", "503"])
      assert.deepEqual(Object.keys(responses[status].headers).sort(), [
        "Blink-Index-Head-Block",
        "Blink-Index-Indexed-Block",
        "Blink-Index-Lag-Seconds",
        "Blink-Index-Stale",
      ], status);
    for (const status of ["400", "429"])
      assert.equal(responses[status].headers, undefined, status);
  } finally {
    await app.close();
  }
});

test("votes sealed until reveal", async () => {
  const state = seeded();
  const reader = fakeProtocolReader(state);
  // A reader that leaks: the service must still show no choice for an unrevealed vote.
  const leaky: ProtocolReader = {
    ...reader,
    votes: async (id, q) => {
      const page = await reader.votes(id, q);
      const raw = state.votes!.filter((v) => v.disputeId === id);
      return { ...page, items: page.items.map((v) => raw.find((r) => r.round === v.round && r.juror === v.juror)!) };
    },
  };
  assert.ok(state.votes!.some((v) => !v.revealed && v.choice !== null));
  for (const r of [reader, leaky]) {
    const app = api(r);
    try {
      const seen: ProtocolVote[] = [];
      let after = "";
      do {
        const res = await app.inject(`/v1/disputes/9?limit=1${after}`);
        assert.equal(res.statusCode, 200, res.body);
        const body = parse("/v1/disputes/:id", res.json());
        assert.deepEqual(body.rounds.map((x: any) => x.round), [0, 1]);
        seen.push(...body.votes);
        after = body.next ? `&after=${encodeURIComponent(body.next)}` : "";
      } while (after);
      assert.equal(seen.length, 3);
      for (const v of seen) assert.equal(v.choice, v.revealed ? 1 : null);
      assert.equal((await app.inject("/v1/disputes/404")).statusCode, 404);
    } finally {
      await app.close();
    }
  }
});

test("pagination stable", async () => {
  const reader = fakeProtocolReader(seeded());
  const app = api(reader);
  try {
    const first = (await app.inject("/v1/markets?limit=2")).json();
    assert.deepEqual(first.items.map((i: any) => i.market.marketId), ["1", "2"]);
    // Rows added behind and ahead of the cursor change neither this page's successor nor its order.
    reader.set({ markets: [...markets(), readMarket(6) as ProtocolMarket] });
    const second = (await app.inject(`/v1/markets?limit=2&after=${first.next}`)).json();
    assert.deepEqual(second.items.map((i: any) => i.market.marketId), ["3", "4"]);
    const third = (await app.inject(`/v1/markets?limit=2&after=${second.next}`)).json();
    assert.deepEqual(third.items.map((i: any) => i.market.marketId), ["5", "6"]);
    assert.equal(third.next, null);
    for (const q of ["limit=0", "limit=101", "limit=x", "extra=1"])
      assert.equal((await app.inject("/v1/markets?" + q)).statusCode, 400, q);
    const d = (await app.inject("/v1/markets/1/disputes?limit=1")).json();
    assert.deepEqual(parse("/v1/markets/:id/disputes", d).items.map((x: any) => x.disputeId), ["9"]);
    const rest = (await app.inject(`/v1/markets/1/disputes?limit=1&after=${d.next}`)).json();
    assert.deepEqual(rest.items.map((x: any) => x.disputeId), ["10"]);
    assert.equal(rest.next, null);
  } finally {
    await app.close();
  }
});

test("the real reader refuses a malformed cursor with INVALID_CURSOR", async () => {
  const t = await fixture();
  try {
    await t.db.query(
      "INSERT INTO protocol.disputes(deployment_id,key,data,as_of_block_hash) VALUES ('d1','10',$1,decode($2,'hex'))",
      [readerContractState().disputes![0], hash(10).slice(2)],
    );
    await t.setRole("blink_api");
    for (const url of [
      "/v1/markets?after=abc",
      "/v1/markets/1/disputes?after=abc",
      "/v1/disputes/10?after=abc",
      "/v1/accounts/" + address(1) + "/positions?after=abc",
      "/v1/accounts/" + address(1) + "/fills?after=abc",
      "/v1/accounts/" + address(1) + "/fills?after=10",
      "/v1/templates?after=abc",
    ]) {
      const r = await t.app.inject(url);
      assert.equal(r.statusCode, 400, url + r.body);
      assert.equal(r.json().code, "INVALID_CURSOR", url);
    }
  } finally {
    await t.close();
  }
});

test("account and position read models decay credit and compute payouts at request time", async () => {
  const reader = fakeProtocolReader({
    ...seeded(),
    jurors: [{ ...seeded().jurors![0]!, address: address(1) }],
    positions: [
      { marketId: "1", account: address(1), yesShares: "5", noShares: "2", takerBoughtShares: "0", redeemedPayoutMicros: "0" },
      { marketId: "5", account: address(1), yesShares: "5", noShares: "2", takerBoughtShares: "0", redeemedPayoutMicros: "0" },
    ],
    markets: markets().map((m) => (m.marketId === "5" ? { ...m, finalOutcome: "YES" as const } : m)),
  });
  const app = api(reader);
  try {
    // Stored credit 100 at t=1000 with the 30-day half-life; NOW is 999000 s later.
    const r = await app.inject(`/v1/accounts/${address(1).toUpperCase().replace("0X", "0x")}`);
    const body = parse("/v1/accounts/:address", r.json());
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(body.creditAt, NOW);
    assert.equal(
      body.roles.MAKER.credit,
      await reader.creditAt(address(1), "MAKER", NOW),
    );
    assert.equal(body.roles.MAKER.hasRole, true);
    assert.equal(body.roles.TAKER.hasRole, false);
    assert.equal(body.juror.address, address(1));
    assert.equal(body.juror.pendingUnstake, "200");
    assert.equal((await app.inject(`/v1/accounts/${address(99)}`)).statusCode, 404);
    const positions = parse(
      "/v1/accounts/:address/positions",
      (await app.inject(`/v1/accounts/${address(1)}/positions`)).json(),
    );
    assert.deepEqual(
      positions.items.map((p: any) => [p.marketId, p.marketState, p.payoutMicros]),
      [["1", "OPEN", null], ["5", "FINAL", "5000000"]],
    );
    const fees = parse("/v1/markets/:id/fees", (await app.inject("/v1/markets/5/fees")).json());
    assert.equal(fees.fees, null);
    assert.equal(
      parse("/v1/templates", (await app.inject("/v1/templates")).json()).items.length,
      2,
    );
    const dep = parse("/v1/deployment", (await app.inject("/v1/deployment")).json());
    assert.equal(dep.deployment.params.commitSeconds, presets.alpha.commitSeconds);
  } finally {
    await app.close();
  }
});

test("a taker asked for with capital letters is still the taker of its fill", async () => {
  const state = seeded();
  const taker = address(0xabc);
  const app = api(fakeProtocolReader({ ...state, fills: [{ ...state.fills![0]!, taker }] }));
  try {
    const url = `/v1/accounts/${taker.replace("abc", "aBC")}/fills`;
    const { items } = parse("/v1/accounts/:address/fills", (await app.inject(url)).json());
    assert.deepEqual(items.map((f: any) => [f.role, f.side, f.costMicros]), [["TAKER", "YES", "3000000"]]);
  } finally {
    await app.close();
  }
});

test("a fill reads from its account's side: the shares it got, their price, their cost and its own fee", async () => {
  const reader = fakeProtocolReader(seeded());
  const p2 = protocolManifest();
  const { params } = p2;
  // The next generation: 18-decimal shares, and a maker fee of a quarter of 1% of the notional.
  const vault: ProtocolDeployment = {
    ...vaultManifest(),
    params: { ...params, feeBps: 100, makerFeeShareBps: 2500 },
  };
  const { makerFeeShareBps: _share, ...old } = params;
  for (const [manifest, makerFee] of [
    [{ ...p2, params: { ...old, feeBps: 100 } } as ProtocolDeployment, "0"],
    [vault, String((5n * UNIT_18) / 400n)],
  ] as const) {
    const app = api(reader, {}, manifest);
    try {
      const url = `/v1/accounts/${address(1)}/fills`;
      const { items, next } = parse("/v1/accounts/:address/fills", (await app.inject(url)).json());
      assert.equal(next, null);
      assert.deepEqual(
        items.map((f: any) => [f.role, f.counterparty, f.side, f.quantity, f.priceBps, f.costMicros, f.feeMicros, f.filledAt]),
        [
          ["MAKER", address(2), "NO", "5", 4000, "2000000", makerFee, 20],
          ["TAKER", address(3), "YES", "5", 6000, "3000000", "30000", 20],
          ["TAKER", address(2), "YES", "5", 6000, "3000000", "30000", 18],
        ],
      );
      const first = parse("/v1/accounts/:address/fills", (await app.inject(`${url}?limit=2`)).json());
      const rest = parse("/v1/accounts/:address/fills", (await app.inject(`${url}?limit=2&after=${first.next}`)).json());
      assert.deepEqual([...first.items, ...rest.items], items);
      assert.deepEqual(parse("/v1/accounts/:address/fills", (await app.inject(`/v1/accounts/${address(99)}/fills`)).json()).items, []);
      assert.equal((await app.inject("/v1/accounts/0x12/fills")).statusCode, 400);
    } finally {
      await app.close();
    }
  }
});

for (const [label, unit] of [
  ["6 decimals", UNIT_6],
  ["18 decimals", UNIT_18],
] as const)
  test(`a final position pays out in the unit of the deployment, with ${label}`, async () => {
    const manifest: ProtocolDeployment = unit === UNIT_6 ? protocolManifest() : vaultManifest();
    const outcomes = ["YES", "NO", "INVALID"] as const;
    const reader = fakeProtocolReader({
      ...seeded(),
      markets: outcomes.map((finalOutcome, i) =>
        readMarket(i + 1, { state: "FINAL", finalOutcome }),
      ) as ProtocolMarket[],
      positions: outcomes.map((_, i) => ({
        marketId: String(i + 1),
        account: address(1),
        yesShares: "5",
        noShares: "2",
        takerBoughtShares: "0",
        redeemedPayoutMicros: "0",
      })),
    });
    const app = api(reader, {}, manifest);
    try {
      const positions = parse(
        "/v1/accounts/:address/positions",
        (await app.inject(`/v1/accounts/${address(1)}/positions`)).json(),
      );
      assert.deepEqual(
        positions.items.map((p: any) => [p.finalOutcome, p.payoutMicros]),
        [
          ["YES", String(5n * unit)],
          ["NO", String(2n * unit)],
          ["INVALID", String((7n * unit) / 2n)],
        ],
      );
    } finally {
      await app.close();
    }
  });

for (const [label, unit] of [
  ["6 decimals", UNIT_6],
  ["18 decimals", UNIT_18],
] as const)
  test(`an INVALID position with a recorded cost is refunded at that cost, with ${label}`, async () => {
    const manifest: ProtocolDeployment = unit === UNIT_6 ? protocolManifest() : vaultManifest();
    // 5 YES and 2 NO shares bought for 3.25 tokens: the refund is that cost, not half a unit a share (3.5 tokens).
    const cost = (13n * unit) / 4n;
    const reader = fakeProtocolReader({
      ...seeded(),
      markets: [readMarket(1, { state: "FINAL", finalOutcome: "INVALID" })] as ProtocolMarket[],
      positions: [
        {
          marketId: "1",
          account: address(1),
          yesShares: "5",
          noShares: "2",
          takerBoughtShares: "0",
          redeemedPayoutMicros: "0",
          costMicros: String(cost),
        },
      ],
    });
    const app = api(reader, {}, manifest);
    try {
      const positions = parse(
        "/v1/accounts/:address/positions",
        (await app.inject(`/v1/accounts/${address(1)}/positions`)).json(),
      );
      assert.deepEqual(
        positions.items.map((p: any) => [p.finalOutcome, p.payoutMicros]),
        [["INVALID", String(cost)]],
      );
      assert.notEqual(String(cost), String((7n * unit) / 2n));
    } finally {
      await app.close();
    }
  });

for (const [label, readDeployment] of [
  ["is not registered", async () => null],
  ["cannot be read", async (): Promise<ProtocolDeployment | null> => { throw new Error("DB_DOWN"); }],
] as const)
  test(`positions answer as before when the deployment ${label}`, async () => {
    const reader = fakeProtocolReader({
      ...seeded(),
      markets: [readMarket(1, { state: "FINAL", finalOutcome: "YES" })] as ProtocolMarket[],
      positions: [
        {
          marketId: "1",
          account: address(1),
          yesShares: "5",
          noShares: "2",
          takerBoughtShares: "0",
          redeemedPayoutMicros: "0",
        },
      ],
    });
    // The unit was given at startup: a failed read of the manifest no longer reaches this route.
    const app = api(reader, {}, protocolManifest(), readDeployment);
    try {
      const res = await app.inject(`/v1/accounts/${address(1)}/positions`);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json().items.map((p: any) => p.payoutMicros), [String(5n * UNIT_6)]);
    } finally {
      await app.close();
    }
  });

test("public GET rate limit covers every read route", async () => {
  const app = api(fakeProtocolReader(seeded()), {
    publicReadLimit: { capacity: 1, refillPerSecond: 1, now: () => 0 },
  });
  try {
    assert.equal((await app.inject("/v1/markets")).statusCode, 200);
    for (const url of [
      "/v1/deployment",
      "/v1/markets",
      "/v1/markets/1",
      "/v1/markets/1/spec",
      "/v1/markets/1/disputes",
      "/v1/disputes/9",
      "/v1/markets/1/fees",
      "/v1/accounts/" + address(1),
      "/v1/accounts/" + address(1) + "/positions",
      "/v1/templates",
    ]) {
      const r = await app.inject(url);
      assert.equal(r.statusCode, 429, url);
      assert.equal(r.json().code, "RATE_LIMITED");
    }
  } finally {
    await app.close();
  }
});

test("every read route is a public GET contract", () => {
  const read = apiContracts.filter(
    (c) => c.method === "GET" && /^\/v1\/(deployment|markets|disputes|accounts|templates)/.test(c.path) && !c.path.includes("forecast") && !c.path.includes("consensus") && !c.path.includes("freshness"),
  );
  assert.equal(read.length, 11);
  for (const c of read) assert.match(c.access, /^public/, c.path);
});

async function marketIds(app: ReturnType<typeof api>, query: string) {
  const ids: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < 20; page++) {
    const path: string = `/v1/markets?${query}${after === null ? "" : `&after=${after}`}`;
    const response = await app.inject(path);
    assert.equal(response.statusCode, 200, response.body);
    const body = parse("/v1/markets", response.json());
    ids.push(...body.items.map((item: { market: { marketId: string } }) => item.market.marketId));
    after = body.next;
    if (after === null) return ids;
  }
  throw new Error("market pages did not end");
}

test("order=desc puts the newest market on the first page and visits every market once", async () => {
  const rows = Array.from({ length: 101 }, (_, i) => readMarket(i + 1) as ProtocolMarket);
  const app = api(fakeProtocolReader({ markets: rows }));
  try {
    const first = await app.inject("/v1/markets?order=desc&limit=100");
    assert.equal(first.statusCode, 200, first.body);
    const page = parse("/v1/markets", first.json());
    assert.equal(page.items[0].market.marketId, "101");
    assert.equal(page.items.at(-1).market.marketId, "2");
    assert.equal(page.next, "2");
    const ids = await marketIds(app, "order=desc&limit=100");
    assert.deepEqual(ids, Array.from({ length: 101 }, (_, i) => String(101 - i)));
    assert.equal(new Set(ids).size, 101);
  } finally {
    await app.close();
  }
});

test("order=desc combines with state and limit", async () => {
  const rows = Array.from({ length: 10 }, (_, i) =>
    readMarket(i + 1, { state: i + 1 >= 6 ? "FINAL" : "OPEN" }),
  ) as ProtocolMarket[];
  const app = api(fakeProtocolReader({ markets: rows }));
  try {
    const first = await app.inject("/v1/markets?order=desc&state=FINAL&limit=2");
    assert.equal(first.statusCode, 200, first.body);
    const page = parse("/v1/markets", first.json());
    assert.deepEqual(
      page.items.map((item: { market: { marketId: string } }) => item.market.marketId),
      ["10", "9"],
    );
    assert.equal(page.next, "9");
    assert.deepEqual(await marketIds(app, "order=desc&state=FINAL&limit=2"), ["10", "9", "8", "7", "6"]);
  } finally {
    await app.close();
  }
});

test("omitted order and order=asc keep markets in ascending id order", async () => {
  const app = api(fakeProtocolReader(seeded()));
  try {
    assert.deepEqual(await marketIds(app, "limit=2"), ["1", "2", "3", "4", "5"]);
    assert.deepEqual(await marketIds(app, "order=asc&limit=2"), ["1", "2", "3", "4", "5"]);
    const omitted = await app.inject("/v1/markets?limit=10");
    const explicit = await app.inject("/v1/markets?order=asc&limit=10");
    assert.equal(omitted.statusCode, 200, omitted.body);
    assert.equal(explicit.statusCode, 200, explicit.body);
    assert.deepEqual(
      omitted.json().items.map((item: { market: { marketId: string } }) => item.market.marketId),
      explicit.json().items.map((item: { market: { marketId: string } }) => item.market.marketId),
    );
  } finally {
    await app.close();
  }
});

test("an order other than asc or desc is rejected", async () => {
  const app = api(fakeProtocolReader(seeded()));
  try {
    for (const order of ["sideways", "DESC", "ascending", ""]) {
      const response = await app.inject(`/v1/markets?order=${order}`);
      assert.equal(response.statusCode, 400, order + " " + response.body);
      assert.equal(response.json().code, "INVALID_REQUEST");
    }
  } finally {
    await app.close();
  }
});
