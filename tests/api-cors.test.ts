import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApi } from "../apps/api/src/server.js";
import { apiContracts } from "../packages/schemas/src/index.js";
import type {
  RouteService,
  ServiceRequest,
  ServiceResponse,
} from "../packages/application/src/route-service.js";

const SITE = "https://blinkmarket.xyz";
const OTHER = "https://preview.example.test";
const missing = {
  code: "NOT_FOUND",
  message: "NOT_FOUND",
  retryable: false,
  details: {},
};
const varyHasOrigin = /(^|,\s*)Origin(\s*,|$)/;

function service(
  paths: string[],
  respond: (request: ServiceRequest) => ServiceResponse = () => ({
    status: 200,
    body: { items: [], nextCursor: null },
  }),
): RouteService {
  return { paths, handle: async (request) => respond(request) };
}

// A public list that answers 200 and a public read that answers 404.
const publicServices = () => [
  service(["/v1/markets"]),
  service(["/v1/markets/:id"], () => ({ status: 404, body: missing })),
];

type Options = Parameters<typeof buildApi>[0] & {
  corsOrigins?: readonly string[];
};

function build(options: Options = {}) {
  return buildApi({
    services: publicServices(),
    corsOrigins: [SITE],
    ...options,
  } as Parameters<typeof buildApi>[0]);
}

const corsHeaders = (headers: Record<string, unknown>) =>
  Object.keys(headers).filter((name) => name.startsWith("access-control-"));

test("an allowed Origin gets Access-Control-Allow-Origin equal to it, Vary: Origin and Expose-Headers Retry-After", async () => {
  const app = build({ corsOrigins: [SITE, OTHER] } as Options);
  try {
    for (const origin of [SITE, OTHER]) {
      const res = await app.inject({
        method: "GET",
        url: "/v1/markets",
        headers: { origin },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["access-control-allow-origin"], origin);
      assert.equal(res.headers["access-control-expose-headers"], "Retry-After");
      assert.match(String(res.headers.vary), varyHasOrigin);
    }
  } finally {
    await app.close();
  }
});

test("a disallowed origin and a request with no Origin get no Access-Control-Allow-Origin and still get Vary: Origin", async () => {
  const app = build();
  try {
    for (const headers of [
      {},
      { origin: "https://evil.example" },
      { origin: "https://blinkmarket.xyz.evil.example" },
      { origin: "http://blinkmarket.xyz" },
      { origin: "https://blinkmarket.xyz:8443" },
      { origin: "null" },
      { origin: "*" },
    ]) {
      const res = await app.inject({
        method: "GET",
        url: "/v1/markets",
        headers,
      });
      assert.equal(res.statusCode, 200, JSON.stringify(headers));
      assert.deepEqual(corsHeaders(res.headers), [], JSON.stringify(headers));
      assert.match(String(res.headers.vary), varyHasOrigin);
    }
  } finally {
    await app.close();
  }
});

test("no response ever carries Access-Control-Allow-Credentials or a wildcard origin", async () => {
  const app = build({
    publicReadLimit: { capacity: 2, refillPerSecond: 1, now: () => 0 },
  });
  try {
    const requests = [
      { method: "GET", url: "/v1/markets" },
      { method: "GET", url: "/v1/markets/7" },
      { method: "GET", url: "/v1/markets/not-an-id" },
      { method: "HEAD", url: "/v1/markets" },
      { method: "OPTIONS", url: "/v1/markets" },
      { method: "OPTIONS", url: "/v1/markets/7" },
      { method: "GET", url: "/v1/markets" },
    ] as const;
    for (const origin of [SITE, "https://evil.example", undefined])
      for (const request of requests) {
        const res = await app.inject({
          ...request,
          headers: origin ? { origin } : {},
        });
        assert.equal(
          res.headers["access-control-allow-credentials"],
          undefined,
        );
        assert.notEqual(res.headers["access-control-allow-origin"], "*");
      }
  } finally {
    await app.close();
  }
});

test("a 429 from the public read limit carries the CORS headers", async () => {
  const app = build({
    publicReadLimit: { capacity: 1, refillPerSecond: 1, now: () => 0 },
  });
  try {
    const headers = { origin: SITE };
    const first = await app.inject({
      method: "GET",
      url: "/v1/markets",
      headers,
    });
    assert.equal(first.statusCode, 200);
    const limited = await app.inject({
      method: "GET",
      url: "/v1/markets",
      headers,
    });
    assert.equal(limited.statusCode, 429);
    assert.ok(limited.headers["retry-after"]);
    assert.equal(limited.headers["access-control-allow-origin"], SITE);
    assert.equal(
      limited.headers["access-control-expose-headers"],
      "Retry-After",
    );
    assert.match(String(limited.headers.vary), varyHasOrigin);
    const stranger = await app.inject({
      method: "GET",
      url: "/v1/markets",
      headers: { origin: "https://evil.example" },
    });
    assert.equal(stranger.statusCode, 429);
    assert.equal(stranger.headers["access-control-allow-origin"], undefined);
    assert.match(String(stranger.headers.vary), varyHasOrigin);
  } finally {
    await app.close();
  }
});

test("a 404 and a 400 from a public route carry the CORS headers too", async () => {
  const app = build();
  try {
    const headers = { origin: SITE };
    const notFound = await app.inject({
      method: "GET",
      url: "/v1/markets/7",
      headers,
    });
    assert.equal(notFound.statusCode, 404);
    const invalid = await app.inject({
      method: "GET",
      url: "/v1/markets/not-an-id",
      headers,
    });
    assert.equal(invalid.statusCode, 400);
    for (const res of [notFound, invalid]) {
      assert.equal(res.headers["access-control-allow-origin"], SITE);
      assert.equal(res.headers["access-control-expose-headers"], "Retry-After");
      assert.match(String(res.headers.vary), varyHasOrigin);
    }
  } finally {
    await app.close();
  }
});

test("a POST route, an admin route, a forecast:write route and /v1/health carry no CORS header, even for an allowed origin", async () => {
  const app = build();
  try {
    const headers = { origin: SITE, "idempotency-key": "cors-test" };
    const cases = [
      // The same path as a public GET, but a POST: no CORS.
      { method: "POST", url: "/v1/suggestions", payload: {} },
      { method: "POST", url: "/v1/content", payload: {} },
      { method: "GET", url: "/v1/admin/pause" },
      { method: "GET", url: "/v1/admin/jobs" },
      { method: "POST", url: "/v1/markets/7/forecasts", payload: {} },
      { method: "POST", url: "/v1/forecasts/7/withdrawal", payload: {} },
      { method: "GET", url: "/v1/rfqs" },
      { method: "GET", url: "/v1/health" },
      { method: "GET", url: "/health/ready" },
      { method: "GET", url: "/v1/config" },
    ] as const;
    for (const request of cases) {
      const res = await app.inject({ ...request, headers });
      assert.deepEqual(
        corsHeaders(res.headers),
        [],
        `${request.method} ${request.url}`,
      );
      assert.equal(
        res.headers.vary,
        undefined,
        `${request.method} ${request.url}`,
      );
    }
  } finally {
    await app.close();
  }
});

test("OPTIONS on a public GET path answers 204 with Allow-Origin for an allowed origin, Allow-Methods GET, HEAD, OPTIONS, Max-Age 600, and no Allow-Headers", async () => {
  const app = build();
  try {
    for (const url of ["/v1/markets", "/v1/markets/7", "/v1/suggestions"]) {
      const res = await app.inject({
        method: "OPTIONS",
        url,
        headers: {
          origin: SITE,
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      });
      assert.equal(res.statusCode, 204, url);
      assert.equal(res.body, "");
      assert.equal(res.headers["access-control-allow-origin"], SITE);
      assert.equal(
        res.headers["access-control-allow-methods"],
        "GET, HEAD, OPTIONS",
      );
      assert.equal(res.headers["access-control-max-age"], "600");
      assert.equal(res.headers["access-control-allow-headers"], undefined);
      assert.match(String(res.headers.vary), varyHasOrigin);
    }
  } finally {
    await app.close();
  }
});

test("OPTIONS with a disallowed origin, or none, has no Allow-Origin", async () => {
  const app = build();
  try {
    for (const headers of [{ origin: "https://evil.example" }, {}]) {
      const res = await app.inject({
        method: "OPTIONS",
        url: "/v1/markets",
        headers,
      });
      assert.equal(res.statusCode, 204);
      assert.equal(res.headers["access-control-allow-origin"], undefined);
      assert.equal(res.headers["access-control-allow-headers"], undefined);
      assert.match(String(res.headers.vary), varyHasOrigin);
    }
  } finally {
    await app.close();
  }
});

test("OPTIONS on a route that is not CORS-eligible is not answered", async () => {
  const app = build();
  try {
    for (const url of [
      "/v1/admin/pause",
      "/v1/health",
      "/v1/content",
      "/v1/rfqs",
    ]) {
      const res = await app.inject({
        method: "OPTIONS",
        url,
        headers: { origin: SITE },
      });
      assert.equal(res.statusCode, 404, url);
      assert.deepEqual(corsHeaders(res.headers), [], url);
    }
  } finally {
    await app.close();
  }
});

test("OPTIONS is not rate limited and spends no token", async () => {
  const app = build({
    publicReadLimit: { capacity: 1, refillPerSecond: 1, now: () => 0 },
  });
  try {
    for (let i = 0; i < 5; i += 1) {
      const res = await app.inject({
        method: "OPTIONS",
        url: "/v1/markets",
        headers: { origin: SITE },
      });
      assert.equal(res.statusCode, 204);
    }
    const read = await app.inject({ method: "GET", url: "/v1/markets" });
    assert.equal(read.statusCode, 200);
  } finally {
    await app.close();
  }
});

test("HEAD behaves like GET", async () => {
  const app = build({
    publicReadLimit: { capacity: 1, refillPerSecond: 1, now: () => 0 },
  });
  try {
    const head = await app.inject({
      method: "HEAD",
      url: "/v1/markets",
      headers: { origin: SITE },
    });
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["access-control-allow-origin"], SITE);
    assert.equal(head.headers["access-control-expose-headers"], "Retry-After");
    assert.match(String(head.headers.vary), varyHasOrigin);
    const limited = await app.inject({
      method: "HEAD",
      url: "/v1/markets",
      headers: { origin: SITE },
    });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.headers["access-control-allow-origin"], SITE);
  } finally {
    await app.close();
  }
});

test("the route set is built from the contracts: every public GET path, and no other", async () => {
  const eligible = new Set(
    apiContracts
      .filter((c) => c.method === "GET" && c.access.startsWith("public"))
      .map((c) => c.path),
  );
  assert.ok(eligible.has("/v1/markets/:id/forecast-windows"));
  assert.ok(eligible.has("/v1/content/:hash"));
  const sample = (path: string) =>
    path
      .replace(":address", "0x" + "1".repeat(40))
      .replace(":txHash", "0x" + "1".repeat(64))
      .replace(":hash", "0x" + "1".repeat(64))
      .replace(/:\w+/g, "7");
  const app = build();
  try {
    for (const contract of apiContracts) {
      if (contract.method !== "GET") continue;
      const res = await app.inject({
        method: "OPTIONS",
        url: sample(contract.path),
        headers: { origin: SITE },
      });
      assert.equal(
        res.statusCode,
        eligible.has(contract.path) ? 204 : 404,
        contract.path,
      );
    }
  } finally {
    await app.close();
  }
});

test("with no corsOrigins option, or an empty list, nothing changes", async () => {
  for (const options of [
    { corsOrigins: undefined },
    { corsOrigins: [] },
  ] as Options[]) {
    const app = build(options);
    try {
      const read = await app.inject({
        method: "GET",
        url: "/v1/markets",
        headers: { origin: SITE },
      });
      assert.equal(read.statusCode, 200);
      assert.deepEqual(corsHeaders(read.headers), []);
      assert.equal(read.headers.vary, undefined);
      const preflight = await app.inject({
        method: "OPTIONS",
        url: "/v1/markets",
        headers: { origin: SITE },
      });
      assert.equal(preflight.statusCode, 404);
      assert.deepEqual(corsHeaders(preflight.headers), []);
    } finally {
      await app.close();
    }
  }
});

test("a Vary header set by a service is kept next to Origin", async () => {
  const app = build({
    services: [
      service(["/v1/markets"], () => ({
        status: 200,
        body: { items: [], nextCursor: null },
        headers: { Vary: "Accept-Encoding" },
      })),
    ],
  });
  try {
    const res = await app.inject({
      method: "GET",
      url: "/v1/markets",
      headers: { origin: SITE },
    });
    const vary = String(res.headers.vary)
      .split(",")
      .map((part) => part.trim());
    assert.ok(vary.includes("Origin"));
    assert.ok(vary.includes("Accept-Encoding"));
  } finally {
    await app.close();
  }
});
