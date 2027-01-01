// Properties of the API's input handling, tried against generated input. The seed is fixed, so a
// run is repeatable; a failure prints the seed and the shrunk counterexample.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import * as fc from "fast-check";
import { z } from "zod";
import { createWindowLimiter } from "../apps/api/src/rate-limit.js";
import { buildApi } from "../apps/api/src/server.js";
import { identityCrypto } from "../packages/adapters/src/identity-crypto.js";
import { postgresIdentityStore } from "../packages/adapters/src/identity-store.js";
import { postgresMarketReadStore } from "../packages/adapters/src/market-read-store.js";
import { postgresTxTrackingStore } from "../packages/adapters/src/tx-tracking-store.js";
import { createIdentityService } from "../packages/application/src/identity.js";
import { createMarketReadService } from "../packages/application/src/market-read.js";
import { createTxTrackingService } from "../packages/application/src/tx-tracking.js";
import {
  apiContracts,
  ApiError,
  CONTENT_MAX_BODY_BYTES,
  CONTENT_MEDIA_TYPES,
  FORECAST_BODY_MAX_BYTES,
  IdempotencyHeaders,
  NO_CONTENT_HASH,
  type HttpContract,
} from "../packages/schemas/src/index.js";
import {
  bindWallet,
  createTestDatabase,
  inviteAgent,
} from "./helpers/database.js";
import { FORECASTERS, forecastFixture } from "./helpers/forecast-fixture.ts";
import { offchainFixture } from "./helpers/offchain-fixture.js";
import {
  protocolManifest,
  seedProtocolDeployment,
  hash as blockHash,
} from "./helpers/protocol-index.js";
import { fakeProtocolReader } from "./helpers/protocol-reader.js";
import { UNIT_6 } from "./helpers/units.js";

const SEED = 20261223;
const settings = (numRuns: number) => ({ seed: SEED, numRuns });

// ---- generators --------------------------------------------------------------------------------

type Def = {
  type: string;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  innerType?: z.ZodType;
  in?: z.ZodType;
  options?: z.ZodType[];
  entries?: Record<string, string>;
  values?: unknown[];
};
const defOf = (schema: z.ZodType) =>
  (schema as unknown as { _zod: { def: Def } })._zod.def;

type Values = fc.Arbitrary<unknown>;
type Leaf = (name: string, def: Def) => Values;

/**
 * Values that follow the shape of `schema`, with `leaf` choosing each leaf: the idea of `shaped` in
 * request-schemas.test.ts, with generated leaves. A key is now and then missing or unexpected.
 */
function shaped(schema: z.ZodType, leaf: Leaf, name = ""): Values {
  const def = defOf(schema);
  switch (def.type) {
    case "object": {
      const entries = Object.entries(def.shape ?? {});
      const children = Object.fromEntries(
        entries.map(([key, child]) => [key, shaped(child, leaf, key)]),
      );
      const requiredKeys = entries
        .filter(
          ([, child]) => !["optional", "default"].includes(defOf(child).type),
        )
        .map(([key]) => key);
      const full = fc.record(children, { requiredKeys });
      return fc.oneof(
        { weight: 20, arbitrary: full },
        { weight: 1, arbitrary: fc.record(children, { requiredKeys: [] }) },
        {
          weight: 1,
          arbitrary: fc
            .tuple(
              full,
              fc.dictionary(fc.string(), fc.jsonValue(), { maxKeys: 2 }),
            )
            .map(([known, extra]) => ({ ...known, ...extra })),
        },
      );
    }
    case "array":
      return fc.array(shaped(def.element!, leaf, name), { maxLength: 7 });
    case "union":
      return fc.oneof(
        ...def.options!.map((option) => shaped(option, leaf, name)),
      );
    case "optional":
    case "nullable":
    case "default":
    case "readonly":
      return shaped(def.innerType!, leaf, name);
    case "pipe":
      return shaped(def.in!, leaf, name);
    default:
      return leaf(name, def);
  }
}

const hex = (bytes: number, max = bytes) =>
  fc
    .uint8Array({ minLength: bytes, maxLength: max })
    .map((b) => "0x" + Buffer.from(b).toString("hex"));
const decimal = fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }).map(String);
const positive = fc.bigInt({ min: 1n, max: 2n ** 64n - 1n }).map(String);
const idempotencyKey = fc.stringMatching(/^[\x21-\x7e]{1,128}$/);
/** Short strings that often trip a parser. */
const awkward = fc.constantFrom(
  "",
  " ",
  ".",
  "..",
  "0",
  "-1",
  "0.55",
  "1e3",
  " 1",
  "9".repeat(400),
  "\0",
  "\ud800",
  "%",
  "%2F",
  "../..",
  "__proto__",
  "toString",
  "null",
);
const anyText = fc.oneof(
  awkward,
  fc.string({ unit: "binary", maxLength: 40 }),
  fc.string({ unit: "binary-ascii", maxLength: 100 }),
);

/** A value the field of this name would accept, so that generated requests reach past validation. */
function valid(name: string, def?: Def): Values {
  if (def?.type === "enum")
    return fc.constantFrom(...Object.values(def.entries!));
  if (def?.type === "literal") return fc.constantFrom(...def.values!);
  switch (name) {
    case "address":
    case "maker":
    case "taker":
      return hex(20);
    case "specHash":
    case "txHash":
    case "hash":
    case "leaf":
    case "contentHash":
      return hex(32);
    case "signature":
      return hex(1, 70);
    case "keyId":
    case "challengeId":
    case "windowId":
      return fc.uuid();
    case "id":
      return fc.oneof(fc.uuid(), positive);
    case "marketId":
    case "quantity":
      return positive;
    case "priceBps":
      return fc.integer({ min: 0, max: 65535 }).map(String);
    case "validAfter":
    case "expiresAt":
    case "nonce":
    case "epoch":
      return decimal;
    case "deploymentId":
      return fc.constantFrom("d1", "p2-alpha-1");
    case "idempotency-key":
      return idempotencyKey;
    case "text":
      return fc.string({ unit: "grapheme", minLength: 20, maxLength: 200 });
    case "sourceUrls":
      return fc.oneof(
        fc.webUrl({ validSchemes: ["https"] }),
        fc
          .string({ unit: "binary-ascii", maxLength: 30 })
          .map((tail) => "https://example.com/" + tail),
        // A URL parser takes all of these. The first is still in the text that would be stored.
        fc
          .constantFrom("\0", "\ud800", "\u{1f600}", "\t", " ")
          .map((odd) => "https://example.com/" + odd),
      );
    case "limit":
      return fc.integer({ min: 1, max: 100 }).map(String);
    case "round":
      return fc.nat();
    case "scheduledAt":
      return fc.oneof(fc.nat(), fc.maxSafeNat());
    case "probabilityBps":
      return fc.integer({ min: 1, max: 9999 });
    case "windows":
      return fc.constantFrom("4", "10", "30");
    case "ids":
      return fc
        .uniqueArray(fc.integer({ min: 1, max: 999 }), {
          minLength: 1,
          maxLength: 20,
        })
        .map((ids) => ids.join(","));
    case "cursor":
      return fc.oneof(
        fc.nat().map(String),
        // The windows cursor, with a time of up to the 15 digits it may have.
        fc
          .tuple(
            fc.oneof(fc.nat(), fc.nat({ max: 10 ** 15 - 1 })),
            fc.constantFrom("DAILY", "PRE_CLOSE"),
          )
          .map(([time, horizon]) => `${time}|${horizon}`),
      );
    case "after":
      return fc.nat().map(String);
    default:
      return fc.string();
  }
}
const mostlyValid: Leaf = (name, def) =>
  fc.oneof(
    { weight: 20, arbitrary: valid(name, def) },
    { weight: 1, arbitrary: fc.oneof(anyText, fc.jsonValue({ maxDepth: 2 })) },
  );
const arbitraryLeaf: Leaf = (name, def) =>
  fc.oneof(valid(name, def), anyText, fc.anything({ maxDepth: 2 }));

const wellFormed = (text: string) => Buffer.from(text, "utf8").toString("utf8");
/** A path parameter longer than the 100 characters a framework router takes by default. */
const longText = fc.string({
  unit: fc.constantFrom("1", "a", "é", "/", "%"),
  minLength: 101,
  maxLength: 3000,
});
const pathParam = (name: string): fc.Arbitrary<string> =>
  fc
    .oneof(
      { weight: 5, arbitrary: valid(name).map(String) },
      { weight: 5, arbitrary: anyText },
      { weight: 5, arbitrary: fc.string({ unit: "grapheme", maxLength: 50 }) },
      { weight: 1, arbitrary: longText },
    )
    .map(wellFormed);

function queryString(contract: HttpContract): fc.Arbitrary<string> {
  const keys = [
    ...Object.keys(contract.query.shape),
    "limit",
    "extra",
    "__proto__",
    "constructor",
    "toString",
  ];
  const encode = (entries: [string, unknown][]) =>
    new URLSearchParams(
      entries.map(([key, value]): [string, string] => [
        key,
        typeof value === "string" ? value : (JSON.stringify(value) ?? ""),
      ]),
    ).toString();
  const pair = fc
    .tuple(
      fc.oneof(fc.constantFrom(...keys), anyText),
      fc.oneof(anyText, decimal),
    )
    .map((entry): [string, unknown] => entry);
  return fc.oneof(
    {
      weight: 12,
      arbitrary: shaped(contract.query, mostlyValid).map((value) =>
        encode(Object.entries(value as object)),
      ),
    },
    { weight: 2, arbitrary: fc.array(pair, { maxLength: 6 }).map(encode) },
    // Unencoded, so broken escapes and empty pairs reach the parser too.
    {
      weight: 1,
      arbitrary: fc.stringMatching(/^[a-zA-Z0-9=&%+.,;[\]_-]{0,60}$/),
    },
    {
      weight: 1,
      arbitrary: fc
        .tuple(fc.constantFrom(...keys), fc.integer({ min: 100, max: 4000 }))
        .map(([key, length]) => key + "=" + "9".repeat(length)),
    },
  );
}

function jsonBody(contract: HttpContract): fc.Arbitrary<string> {
  const stringify = (value: unknown) => JSON.stringify(value) ?? "";
  return fc.oneof(
    ...(contract.body
      ? [
          {
            weight: 16,
            arbitrary: shaped(contract.body, mostlyValid).map(stringify),
          },
          {
            weight: 4,
            arbitrary: shaped(contract.body, arbitraryLeaf).map(stringify),
          },
        ]
      : []),
    { weight: 4, arbitrary: fc.jsonValue().map(stringify) },
    { weight: 2, arbitrary: anyText },
    {
      weight: 1,
      arbitrary: fc.constantFrom(
        "{",
        '{"__proto__":{"a":1}}',
        "[".repeat(5000),
      ),
    },
    // Over each body limit: suggestions, RFQs and forecasts, the default, content.
    {
      weight: 1,
      arbitrary: fc
        .constantFrom(8193, 20_001, 65_537, CONTENT_MAX_BODY_BYTES + 1)
        .map((length) => JSON.stringify("x".repeat(length))),
    },
  );
}

const contentType = fc.oneof(
  { weight: 10, arbitrary: fc.constant("application/json") },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      ...CONTENT_MEDIA_TYPES,
      "Text/Plain; charset=utf-8",
      "application/json; charset=latin9",
      "application/xml",
      "application/x-www-form-urlencoded",
      "multipart/form-data",
      "nonsense",
      "",
    ),
  },
  { weight: 1, arbitrary: fc.stringMatching(/^[ -~]{0,40}$/) },
);

type Generated = {
  route: string;
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  payload?: string | Buffer;
};
type Parts = {
  /** The path segment, already encoded, for the parameter of this name. */
  segment?: (name: string) => fc.Arbitrary<string>;
  authorization?: fc.Arbitrary<string | undefined>;
  body?: fc.Arbitrary<string | Buffer | undefined>;
};
const encodedParam = (name: string) => pathParam(name).map(encodeURIComponent);
const anyAuthorization = fc.option(fc.stringMatching(/^[ -~]{0,80}$/), {
  nil: undefined,
});

/** One request to a contract's route, with every part of it generated. */
function requests(
  contract: HttpContract,
  parts: Parts = {},
): fc.Arbitrary<Generated> {
  const names = Object.keys(contract.params.shape);
  const segments = fc.tuple(...names.map(parts.segment ?? encodedParam));
  const post = contract.method === "POST";
  // A route that takes no body mostly gets none, so that requests reach its handler.
  const body =
    parts.body ??
    (contract.body || contract.rawRequest
      ? jsonBody(contract)
      : fc.oneof(
          { weight: 3, arbitrary: fc.constant(undefined) },
          { weight: 1, arbitrary: jsonBody(contract) },
        ));
  return fc
    .record({
      segments,
      query: queryString(contract),
      authorization: parts.authorization ?? anyAuthorization,
      key: fc.oneof(
        {
          weight: 6,
          arbitrary: idempotencyKey as fc.Arbitrary<string | undefined>,
        },
        { weight: 1, arbitrary: fc.stringMatching(/^[ -~]{0,200}$/) },
        { weight: 1, arbitrary: fc.constant(undefined) },
      ),
      type: post ? contentType : fc.constant(""),
      body: post ? body : fc.constant(undefined),
    })
    .map((r) => {
      let next = 0;
      const path = contract.path.replace(
        /:[A-Za-z]+/g,
        () => r.segments[next++]!,
      );
      return {
        route: `${contract.method} ${contract.path}`,
        method: contract.method,
        url: path + (r.query ? "?" + r.query : ""),
        headers: {
          ...(r.authorization === undefined
            ? {}
            : { authorization: r.authorization }),
          ...(r.key === undefined ? {} : { "idempotency-key": r.key }),
          ...(r.type && r.body !== undefined ? { "content-type": r.type } : {}),
        },
        ...(r.body === undefined ? {} : { payload: r.body }),
      };
    });
}

type Api = ReturnType<typeof buildApi>;
const send = (app: Api, { route: _route, ...request }: Generated) =>
  app.inject(request);
const described = (request: Generated, status: number, body: string) =>
  `${request.route} -> ${status} ${body.slice(0, 300)}`;
function assertApiError(body: string, detail: string) {
  let json: unknown;
  assert.doesNotThrow(() => (json = JSON.parse(body)), detail);
  assert.ok(ApiError.safeParse(json).success, "not an ApiError: " + detail);
}

// ---- schemas -----------------------------------------------------------------------------------

const requestSchemas: [string, z.ZodType][] = [["headers", IdempotencyHeaders]];
for (const c of apiContracts) {
  const name = `${c.method} ${c.path}`;
  requestSchemas.push([`${name} params`, c.params], [`${name} query`, c.query]);
  if (c.body) requestSchemas.push([`${name} body`, c.body]);
}

test("no request schema throws on arbitrary input", async () => {
  for (const [name, schema] of requestSchemas)
    await fc.assert(
      fc.property(
        fc.constant(name),
        fc.oneof(fc.anything(), fc.jsonValue(), shaped(schema, arbitraryLeaf)),
        (_name, value) => void schema.safeParse(value),
      ),
      settings(150),
    );
});

test("parsing what a request schema accepted gives the same value again", async () => {
  // FreshnessBatchQuery turns `ids` from a comma-separated string into a list, so its own output is
  // not its input: it is written back as a string (encode, then decode). Every other request
  // schema takes its own output as it is.
  const batch = apiContracts.find(
    (c) => c.path === "/v1/markets/freshness",
  )!.query;
  for (const [name, schema] of requestSchemas) {
    let accepted = 0;
    await fc.assert(
      fc.property(
        fc.constant(name),
        shaped(schema, mostlyValid),
        (_name, value) => {
          const first = schema.safeParse(value);
          if (!first.success) return;
          accepted++;
          const data = first.data as { ids?: string[] };
          const second = schema.safeParse(
            schema === batch ? { ...data, ids: data.ids!.join(",") } : data,
          );
          assert.ok(second.success, `${name}: the parsed value is refused`);
          assert.deepStrictEqual(second.data, first.data, name);
        },
      ),
      settings(150),
    );
    assert.ok(accepted > 0, `${name}: no generated value was accepted`);
  }
});

// ---- the router, with no services --------------------------------------------------------------

/**
 * The statuses server.ts gives a request it refuses or does not implement: 400 (schema, or a body
 * that cannot be parsed), 404 (no such route), 413, 415, 501, and 401 where a raw-byte route is
 * called without a credential.
 */
const scaffoldStatuses = (contract: HttpContract) => [
  400,
  404,
  413,
  415,
  501,
  ...(contract.rawRequest ? [401] : []),
];
const unlimited = { limit: 1_000_000, windowSeconds: 60 };
const unlimitedNode = () => ({
  perKey: createWindowLimiter(unlimited),
  perIp: createWindowLimiter(unlimited),
});

async function refusedByScaffold(
  contracts: readonly HttpContract[],
  segment: ((name: string) => fc.Arbitrary<string>) | undefined,
  numRuns: number,
) {
  const app = buildApi({
    suggestionLimits: { perIp: unlimited, global: unlimited },
  });
  app.log.level = "silent";
  const seen = new Set<number>();
  try {
    for (const contract of contracts)
      await fc.assert(
        fc.asyncProperty(
          requests(contract, segment ? { segment } : {}),
          async (request) => {
            const res = await send(app, request);
            seen.add(res.statusCode);
            const detail = described(request, res.statusCode, res.body);
            assert.ok(
              scaffoldStatuses(contract).includes(res.statusCode),
              detail,
            );
            assertApiError(res.body, detail);
          },
        ),
        settings(numRuns),
      );
  } finally {
    await app.close();
  }
  return seen;
}
const withParams = apiContracts.filter(
  (c) => Object.keys(c.params.shape).length > 0,
);

test("every route refuses generated parameters, queries and bodies in a documented way", async () => {
  const seen = await refusedByScaffold(apiContracts, undefined, 60);
  for (const status of [400, 401, 413, 415, 501])
    assert.ok(seen.has(status), `no generated request was answered ${status}`);
});

test("a path parameter longer than 100 characters is refused in a documented way", async () => {
  await refusedByScaffold(
    withParams,
    () => longText.map(encodeURIComponent),
    10,
  );
});

const around = fc.stringMatching(/^[a-z0-9]{0,8}$/);
const join = (parts: string[]) => parts.join("");
/** A path segment that decodeURIComponent throws on, by construction: `around` holds no "%". */
const brokenSegment = fc.oneof(
  fc
    .tuple(
      around,
      fc.oneof(
        // One byte over 0x7F: a lone or cut-off part of a sequence, or a byte UTF-8 never uses.
        fc
          .integer({ min: 0x80, max: 0xff })
          .map((byte) => "%" + byte.toString(16)),
        // A wrong second byte, a surrogate and an overlong form.
        fc.constantFrom("%C3%28", "%ED%A0%80", "%C0%AF"),
        // A "%" that two hex digits do not follow.
        fc.stringMatching(/^%(%|[g-z]|[0-9a-fA-F][g-z])$/),
      ),
      around,
    )
    .map(join),
  // Broken only at the end of the segment: a digit after it would complete the escape.
  fc
    .tuple(
      around,
      fc.oneof(fc.stringMatching(/^%[0-9a-fA-F]?$/), fc.constant("%E0%A4%A")),
    )
    .map(join),
);

// The router decodes the path before it looks for a route, so no route's own checks (credential,
// media type, body size) get to answer: it is this one refusal for every method and path.
test("a broken percent escape in a path is refused as an invalid request", async () => {
  const app = buildApi();
  app.log.level = "silent";
  try {
    for (const contract of withParams)
      await fc.assert(
        fc.asyncProperty(
          requests(contract, { segment: () => brokenSegment }),
          async (request) => {
            assert.throws(
              () => decodeURIComponent(request.url.split("?")[0]!),
              URIError,
              "the generated path decodes: " + request.url,
            );
            const res = await send(app, request);
            const detail = described(request, res.statusCode, res.body);
            assert.equal(res.statusCode, 400, detail);
            assertApiError(res.body, detail);
            assert.equal(res.json().code, "INVALID_REQUEST", detail);
          },
        ),
        settings(20),
      );
  } finally {
    await app.close();
  }
});

// ---- real services -----------------------------------------------------------------------------

const contractAt = (route: string) =>
  apiContracts.find((c) => `${c.method} ${c.path}` === route)!;
const contractsOf = (paths: readonly string[]) =>
  apiContracts.filter((c) => paths.includes(c.path));

/** A header of one of the agents' keys, no header, garbage, or a key with a wrong secret. */
function credentials(agents: { apiKey: string }[]) {
  return fc.oneof(
    {
      weight: 8,
      arbitrary: fc.constantFrom(
        ...agents.map((a): string | undefined => "Bearer " + a.apiKey),
      ),
    },
    { weight: 1, arbitrary: anyAuthorization },
    {
      weight: 1,
      arbitrary: fc
        .tuple(fc.constantFrom(...agents), hex(32))
        .map(
          ([agent, secret]) =>
            "Bearer " + agent.apiKey.split(".")[0] + "." + secret.slice(2),
        ),
    },
  );
}

/** A parameter that often names something the fixture holds. */
const knownOr =
  (known: Record<string, string[]>) =>
  (name: string): fc.Arbitrary<string> =>
    known[name]
      ? fc.oneof(
          { weight: 3, arbitrary: fc.constantFrom(...known[name]!) },
          { weight: 1, arbitrary: encodedParam(name) },
        )
      : encodedParam(name);

/** The statuses answered (alone and with the request's route), and the error codes of the refusals. */
type Seen = Set<number | string>;

/**
 * Every answer is a success that matches the contract, or a refusal (4xx or 501) that is an
 * ApiError and leaves `snapshot` as it was.
 */
async function answersCleanly(
  app: Api,
  contract: HttpContract,
  arbitrary: fc.Arbitrary<Generated>,
  snapshot: () => Promise<unknown>,
  numRuns: number,
  seen: Seen,
) {
  await fc.assert(
    fc.asyncProperty(arbitrary, async (request) => {
      const before = await snapshot();
      const res = await send(app, request);
      seen.add(res.statusCode);
      seen.add(`${res.statusCode} ${request.route}`);
      const detail = described(request, res.statusCode, res.body);
      if (res.statusCode >= 200 && res.statusCode < 300) {
        assert.equal(res.statusCode, contract.status, detail);
        const body: unknown = contract.rawResponse ? res.body : res.json();
        assert.ok(
          contract.response.safeParse(body).success,
          "wrong shape: " + detail,
        );
        return;
      }
      assert.ok(
        (res.statusCode >= 400 && res.statusCode < 500) ||
          res.statusCode === 501,
        detail,
      );
      assertApiError(res.body, detail);
      seen.add(res.json().code);
      assert.deepStrictEqual(
        await snapshot(),
        before,
        "wrote while refusing: " + detail,
      );
    }),
    settings(numRuns),
  );
}
const assertSeen = (seen: Seen, expected: (number | string)[]) => {
  for (const answer of expected)
    assert.ok(seen.has(answer), `no generated request was answered ${answer}`);
};

type Offchain = Awaited<ReturnType<typeof offchainFixture>>;
const offchainRows = async (f: Offchain) => ({
  ...(
    await f.t.db.query<Record<string, string>>(
      `SELECT (SELECT count(*) FROM content.objects)::text AS objects,
        (SELECT count(*) FROM suggestions.items)::text AS suggestions,
        (SELECT count(*) FROM suggestions.claims)::text AS claims,
        (SELECT count(*) FROM suggestions.spec_links)::text AS links`,
    )
  ).rows[0],
  files: (await readdir(f.directory, { recursive: true })).length,
});
const openOffchain = () =>
  offchainFixture({
    suggestionLimits: { perIp: unlimited, global: unlimited },
  });
async function addSuggestion(f: Offchain) {
  const res = await f.app.inject({
    method: "POST",
    url: "/v1/suggestions",
    payload: { text: "Will the fixture suggestion be claimed by a creator?" },
  });
  assert.equal(res.statusCode, 201, res.body);
  return (res.json() as { id: string }).id;
}

test("the content service answers cleanly and writes nothing when it refuses", async () => {
  const f = await openOffchain();
  try {
    const suggestionId = await addSuggestion(f);
    const stored = await f.upload(
      f.agents.creator,
      "stored before the property",
      "text/plain",
    );
    assert.equal(stored.statusCode, 201, stored.body);
    const { creator, forecaster, stranger, scopeless } = f.agents;
    // The creator holds a claim, so that a generated spec naming the suggestion is linked to it.
    const claim = await f.app.inject({
      method: "POST",
      url: `/v1/suggestions/${suggestionId}/claims`,
      headers: f.bearer(creator),
    });
    assert.equal(claim.statusCode, 201, claim.body);
    const authorization = credentials([
      creator,
      forecaster,
      stranger,
      scopeless,
    ]);
    const marketSpec = fc
      .record({
        schema: fc.constant("blink.market-spec/0.2"),
        title: fc.string({ maxLength: 20 }),
        question: fc.string({ maxLength: 40 }),
        class: fc.constantFrom("A", "B", "C"),
        resolution: fc.constant({
          yes: "It happened.",
          no: "It did not happen.",
        }),
        sources: fc.constant(["https://example.org/source"]),
        suggestionId: fc.oneof(fc.constant(suggestionId), fc.uuid(), anyText),
      })
      .map((spec) => JSON.stringify(spec));
    const bytes = fc.oneof(
      {
        weight: 6,
        arbitrary: fc.uint8Array({ maxLength: 300 }).map((b) => Buffer.from(b)),
      },
      { weight: 4, arbitrary: marketSpec },
      { weight: 3, arbitrary: anyText },
      {
        weight: 1,
        arbitrary: fc.constant(Buffer.alloc(CONTENT_MAX_BODY_BYTES + 1)),
      },
    );
    const seen = new Set<number | string>();
    const [upload, download] = [
      contractAt("POST /v1/content"),
      contractAt("GET /v1/content/:hash"),
    ];
    await answersCleanly(
      f.app,
      upload,
      requests(upload, { authorization, body: bytes }),
      () => offchainRows(f),
      150,
      seen,
    );
    const hash = (stored.json() as { hash: string }).hash;
    await answersCleanly(
      f.app,
      download,
      requests(download, { authorization, segment: knownOr({ hash: [hash] }) }),
      () => offchainRows(f),
      60,
      seen,
    );
    assertSeen(seen, [200, 201, 400, 401, 403, 404, 413, 415]);
  } finally {
    await f.close();
  }
});

test("the suggestion service answers cleanly and writes nothing when it refuses", async () => {
  const f = await openOffchain();
  try {
    const id = await addSuggestion(f);
    const { creator, forecaster, stranger, scopeless } = f.agents;
    const authorization = credentials([
      creator,
      forecaster,
      stranger,
      scopeless,
    ]);
    const seen = new Set<number | string>();
    for (const [route, numRuns] of [
      ["POST /v1/suggestions", 150],
      ["GET /v1/suggestions", 60],
      ["GET /v1/suggestions/:id", 40],
      ["POST /v1/suggestions/:id/claims", 80],
    ] as const) {
      const contract = contractAt(route);
      await answersCleanly(
        f.app,
        contract,
        requests(contract, { authorization, segment: knownOr({ id: [id] }) }),
        () => offchainRows(f),
        numRuns,
        seen,
      );
    }
    assertSeen(seen, [200, 201, 400, 401, 403, 404, 409, 413, 415]);
  } finally {
    await f.close();
  }
});

/**
 * What the forecast service has stored: the fixture's row counts, and the idempotency records
 * themselves, because the API may update those in place. Every column is compared, in primary key
 * order: neither a replay nor a refusal may change any of them.
 */
const forecastRows = async (
  f: Awaited<ReturnType<typeof forecastFixture>>,
) => ({
  ...(await f.stored()),
  keys: (
    await f.t.db.query<{ record: { key: string } }>(
      `SELECT to_jsonb(r) AS record FROM operations.idempotency_records r
        ORDER BY operator_id,endpoint_scope,key`,
    )
  ).rows.map((row) => row.record),
});

test("the forecast service answers cleanly and writes nothing when it refuses", async () => {
  const f = await forecastFixture({ signatureLimits: unlimitedNode() });
  try {
    const open = await f.addWindow(600);
    const closed = await f.addWindow(60);
    const answer = await f.insertAnswer(
      open.id,
      { agent: f.agents.b, address: FORECASTERS.b.address },
      7000,
    );
    await f.insertAnswer(
      closed.id,
      { agent: f.agents.a, address: FORECASTERS.a.address },
      6000,
    );
    await f.clock(120);
    await f.asWorker(() => f.scheduler().closeDue());
    // Correctly signed submissions, so that generated requests also reach admission.
    const signed: Record<string, unknown>[] = [];
    for (const signer of [FORECASTERS.a, FORECASTERS.b, FORECASTERS.c])
      for (const probabilityBps of [6000, 6100]) {
        const message = f.message(signer, open, { probabilityBps });
        signed.push(f.body(message, await f.sign(signer, message)));
      }
    const submission = fc.oneof(
      { weight: 6, arbitrary: fc.constantFrom(...signed) },
      {
        weight: 2,
        arbitrary: fc
          .tuple(
            fc.constantFrom(...signed),
            fc.constantFrom(
              "horizon",
              "scheduledAt",
              "probabilityBps",
              "contentHash",
              "signature",
            ),
            fc.oneof(
              anyText,
              fc.jsonValue({ maxDepth: 2 }),
              hex(32),
              fc.nat(),
              fc.maxSafeNat(),
            ),
          )
          .map(([body, field, value]) => ({ ...body, [field]: value })),
      },
    );
    const { a, b, c, wallet, outsider, readOnly } = f.agents;
    // Answers for a window of their own, which no other request can answer first: under a
    // recurring key an agent's first answer is admitted and its other one is a conflict.
    const own = await f.addWindow(900);
    const recurring: { agent: typeof a; body: Record<string, unknown> }[] = [];
    for (const [agent, signer] of [
      [a, FORECASTERS.a],
      [c, FORECASTERS.c],
    ] as const)
      for (const probabilityBps of [6000, 6100]) {
        const message = f.message(signer, own, { probabilityBps });
        const body = f.body(message, await f.sign(signer, message));
        recurring.push({ agent, body });
      }
    const authorization = credentials([a, b, c, wallet, outsider, readOnly]);
    const snapshot = async () => ({
      // An admitted answer's Idempotency-Key is kept in these; a refused one must stay free.
      ...(await forecastRows(f)),
      windows: (
        await f.t.db.query(
          `SELECT count(*)::text AS n, count(merkle_root)::text AS roots FROM forecasts.windows`,
        )
      ).rows[0],
    });
    const segment = (path: string) =>
      knownOr(
        path.startsWith("/v1/markets/")
          ? { id: ["1"] }
          : path.startsWith("/v1/forecasters")
            ? { address: [FORECASTERS.a.address] }
            : path.startsWith("/v1/forecasts/")
              ? { id: [answer] }
              : { id: [open.id, closed.id] },
      );
    const seen = new Set<number | string>();
    // A signed answer that only its size refuses: JSON may end in spaces.
    const overLimit: Generated = {
      route: "POST /v1/markets/:id/forecasts, one byte over the limit",
      method: "POST",
      url: "/v1/markets/1/forecasts",
      headers: {
        authorization: "Bearer " + a.apiKey,
        "content-type": "application/json",
        "idempotency-key": "over-limit-key",
      },
      payload: JSON.stringify(signed[0]).padEnd(FORECAST_BODY_MAX_BYTES + 1),
    };
    const contracts = contractsOf([
      "/v1/markets/:id/forecast-windows",
      "/v1/markets/:id/forecasts",
      "/v1/forecasts/:id/withdrawal",
      "/v1/forecast-windows/:id",
      "/v1/forecast-windows/:id/proof",
      "/v1/markets/:id/consensus",
      "/v1/markets/:id/freshness",
      "/v1/markets/freshness",
      "/v1/forecasters",
      "/v1/forecasters/:address",
    ]);
    for (const contract of contracts) {
      const submit =
        contract.method === "POST" && contract.path.endsWith("/forecasts");
      let arbitrary = requests(contract, {
        authorization,
        segment: segment(contract.path),
        ...(submit
          ? {
              body: fc.oneof(
                {
                  weight: 3,
                  arbitrary: submission.map((body) => JSON.stringify(body)),
                },
                { weight: 1, arbitrary: jsonBody(contract) },
              ),
            }
          : {}),
      });
      // Part of the time an agent that may answer sends one of its recurring answers under the one
      // key, and part of the time an answer is over the route's body limit.
      if (submit)
        arbitrary = fc.oneof(
          { weight: 6, arbitrary },
          {
            weight: 1,
            arbitrary: fc.constantFrom(...recurring).map(({ agent, body }) => ({
              route: "POST /v1/markets/:id/forecasts",
              method: "POST" as const,
              url: "/v1/markets/1/forecasts",
              headers: {
                authorization: "Bearer " + agent.apiKey,
                "content-type": "application/json",
                "idempotency-key": "recurring-key",
              },
              payload: JSON.stringify(body),
            })),
          },
          { weight: 1, arbitrary: fc.constant(overLimit) },
        );
      // The list needs a windowId, which a generated query rarely names.
      if (contract.method === "GET" && contract.path.endsWith("/forecasts"))
        arbitrary = fc.oneof(
          arbitrary,
          fc
            .tuple(arbitrary, fc.constantFrom(open.id, closed.id))
            .map(([r, id]) => ({
              ...r,
              url: `/v1/markets/1/forecasts?windowId=${id}`,
            })),
        );
      await answersCleanly(
        f.app,
        contract,
        arbitrary,
        snapshot,
        submit ? 250 : 40,
        seen,
      );
    }
    assertSeen(seen, [200, 201, 400, 401, 403, 404, 409, 413, 415]);
    assertSeen(seen, [`413 ${overLimit.route}`, "IDEMPOTENCY_CONFLICT"]);
  } finally {
    await f.close();
  }
});

/** The transaction hint service and its read route, as tx-tracking.test.ts mounts them. */
async function txFixture() {
  const t = await createTestDatabase();
  await seedProtocolDeployment(t.pool, "d1", protocolManifest("d1"));
  await t.db.query(
    `INSERT INTO chain.cursors(deployment_id,block_number,block_hash,block_timestamp,head_number,finalized_number,synced_at)
     VALUES ('d1',10,decode($1,'hex'),1000,10,3,blink.now())`,
    [blockHash(10).slice(2)],
  );
  const agent = (name: string) =>
    inviteAgent(t, { name, scopes: ["forecast:write"] });
  const taker = await agent("taker");
  const other = await agent("other");
  const unbound = await agent("unbound");
  await bindWallet(t, taker.agentId, "0x" + "11".repeat(20));
  await bindWallet(t, other.agentId, "0x" + "22".repeat(20));
  const reader = fakeProtocolReader();
  const app = buildApi({
    services: [
      createTxTrackingService({
        store: postgresTxTrackingStore(t.pool),
        chain: { exists: async () => true },
        lookupLimits: unlimitedNode(),
        identity: createIdentityService(
          postgresIdentityStore(t.pool),
          identityCrypto,
          "https://blink.example",
        ),
        reader,
        deploymentId: "d1",
      }),
      createMarketReadService({
        store: postgresMarketReadStore(t.pool),
        reader,
        content: { get: async () => null, getUpTo: async () => null },
        deployment: async () => null,
        unit: UNIT_6,
      }),
    ],
  });
  app.log.level = "silent";
  await t.setRole("blink_api");
  return {
    app,
    agents: [taker, other, unbound],
    taker,
    rows: async () =>
      (await t.db.query("SELECT count(*)::text AS n FROM chain.transactions"))
        .rows[0],
    async close() {
      try {
        await app.close();
      } finally {
        await t.close();
      }
    },
  };
}

test("the transaction hint service answers cleanly and writes nothing when it refuses", async () => {
  const f = await txFixture();
  try {
    const known = "0x" + "50".repeat(32);
    const [hint, read] = [
      contractAt("POST /v1/transactions"),
      contractAt("GET /v1/transactions/:txHash"),
    ];
    const seen = new Set<number | string>();
    const authorization = credentials(f.agents);
    await answersCleanly(
      f.app,
      hint,
      requests(hint, {
        authorization,
        body: fc.oneof(
          {
            weight: 2,
            arbitrary: fc.constant(JSON.stringify({ txHash: known })),
          },
          { weight: 5, arbitrary: jsonBody(hint) },
        ),
      }),
      f.rows,
      200,
      seen,
    );
    const stored = await f.app.inject({
      method: "POST",
      url: "/v1/transactions",
      headers: { authorization: "Bearer " + f.taker.apiKey },
      payload: { txHash: "0x" + "51".repeat(32) },
    });
    assert.equal(stored.statusCode, 202, stored.body);
    const readRequests = requests(read, {
      authorization,
      segment: knownOr({ txHash: ["0x" + "51".repeat(32)] }),
    });
    await answersCleanly(
      f.app,
      read,
      fc.oneof(
        readRequests,
        readRequests.map((r) => ({
          ...r,
          url: `/v1/transactions/0x${"51".repeat(32)}?deploymentId=d1`,
        })),
      ),
      f.rows,
      60,
      seen,
    );
    assertSeen(seen, [200, 202, 400, 401, 403, 404, 409, 413, 415]);
  } finally {
    await f.close();
  }
});

// ---- idempotency -------------------------------------------------------------------------------

/** Sends `request` twice; both answers must be `status` with the same body, the second writing nothing. */
async function repeatsItself(
  app: Api,
  request: Generated,
  status: number,
  rows: () => Promise<unknown>,
) {
  const first = await send(app, request);
  assert.equal(
    first.statusCode,
    status,
    described(request, first.statusCode, first.body),
  );
  const after = await rows();
  const second = await send(app, request);
  assert.deepStrictEqual(
    [second.statusCode, second.body],
    [first.statusCode, first.body],
    request.route,
  );
  assert.deepStrictEqual(
    await rows(),
    after,
    "a repeat wrote: " + request.route,
  );
  return first;
}

// The forecast submission is the one POST that takes an Idempotency-Key. Its withdrawal is
// documented as repeatable without one.
test("repeating a forecast submission or its withdrawal changes nothing", async () => {
  const f = await forecastFixture({ signatureLimits: unlimitedNode() });
  try {
    let windows = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 9999 }),
        fc.oneof(fc.constant(NO_CONTENT_HASH), hex(32)),
        idempotencyKey,
        async (probabilityBps, contentHash, key) => {
          // A forecaster answers a window once and a key names one answer, so each case gets its own.
          const window = await f.addWindow(600 + windows++);
          const message = f.message(FORECASTERS.a, window, {
            probabilityBps,
            contentHash,
          });
          const headers = {
            authorization: "Bearer " + f.agents.a.apiKey,
            "idempotency-key": `${windows}-${key}`.slice(0, 128),
          };
          const before = await forecastRows(f);
          const rows = () => forecastRows(f);
          await repeatsItself(
            f.app,
            {
              route: "POST /v1/markets/:id/forecasts",
              method: "POST",
              url: "/v1/markets/1/forecasts",
              headers: { ...headers, "content-type": "application/json" },
              payload: JSON.stringify(
                f.body(message, await f.sign(FORECASTERS.a, message)),
              ),
            },
            201,
            rows,
          );
          const submitted = await rows();
          assert.equal(submitted.submissions, before.submissions + 1);
          // One record is added for the key, and the earlier ones are as they were.
          assert.equal(submitted.keys.length, before.keys.length + 1);
          assert.deepStrictEqual(
            submitted.keys.filter((r) => r.key !== headers["idempotency-key"]),
            before.keys,
          );
          const list = await f.get(
            `/v1/markets/1/forecasts?windowId=${window.id}`,
            f.agents.a,
          );
          const id = (list.json() as { items: { submissionId: string }[] })
            .items[0]!.submissionId;
          await repeatsItself(
            f.app,
            {
              route: "POST /v1/forecasts/:id/withdrawal",
              method: "POST",
              url: `/v1/forecasts/${id}/withdrawal`,
              headers,
            },
            200,
            rows,
          );
          const withdrawn = await rows();
          assert.equal(withdrawn.annotations, before.annotations + 1);
          assert.deepStrictEqual(withdrawn.keys, submitted.keys);
        },
      ),
      settings(15),
    );
  } finally {
    await f.close();
  }
});

// Upload and transaction hint take no key: the bytes' hash and the transaction hash are the key.
// Suggestions are documented as not idempotent, and a second claim is refused (409) by design.
test("repeating an upload or a transaction hint changes nothing", async () => {
  const content = await openOffchain();
  // Bytes that are what their media type says, so that the upload is one that succeeds.
  const upload = fc.oneof(
    fc.record({
      type: fc.constant("application/json"),
      bytes: fc.jsonValue().map((value) => Buffer.from(JSON.stringify(value))),
    }),
    fc.record({
      type: fc.constantFrom(
        ...CONTENT_MEDIA_TYPES.filter((type) => type !== "application/json"),
      ),
      bytes: fc.uint8Array({ minLength: 1, maxLength: 300 }),
    }),
  );
  try {
    const transactions = await txFixture();
    try {
      await fc.assert(
        fc.asyncProperty(
          upload,
          idempotencyKey,
          async ({ type, bytes }, key) => {
            await repeatsItself(
              content.app,
              {
                route: "POST /v1/content",
                method: "POST",
                url: "/v1/content",
                headers: {
                  ...content.bearer(content.agents.creator),
                  "content-type": type,
                  "idempotency-key": key,
                },
                payload: Buffer.from(bytes),
              },
              201,
              () => offchainRows(content),
            );
          },
        ),
        settings(40),
      );
      await fc.assert(
        fc.asyncProperty(hex(32), idempotencyKey, async (txHash, key) => {
          await repeatsItself(
            transactions.app,
            {
              route: "POST /v1/transactions",
              method: "POST",
              url: "/v1/transactions",
              headers: {
                authorization: "Bearer " + transactions.taker.apiKey,
                "content-type": "application/json",
                "idempotency-key": key,
              },
              payload: JSON.stringify({ txHash }),
            },
            202,
            transactions.rows,
          );
        }),
        settings(40),
      );
    } finally {
      await transactions.close();
    }
  } finally {
    await content.close();
  }
});
