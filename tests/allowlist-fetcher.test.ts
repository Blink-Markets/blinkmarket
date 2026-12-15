import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { PassThrough } from "node:stream";
import dns from "node:dns/promises";
import os from "node:os";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { FetchError } from "../packages/domain/src/network-policy.ts";
import type { FetchTransport } from "../packages/ports/src/index.js";
import {
  allowlistFetcher,
  localSubnetCidrs,
  httpsRequestOptions,
  httpsTransport,
} from "../packages/adapters/src/allowlist-fetcher.js";

const MIB = 1024 * 1024;
const policy = {
  exactUrl: "https://ir.example.test/q1.html",
  redirectPrefixes: ["https://cdn.example.test/files/"],
  allowedMime: ["text/html", "application/pdf", "text/plain"],
};
const hosts: Record<string, { address: string; family: 4 | 6 }[]> = {
  "ir.example.test": [{ address: "93.184.216.34", family: 4 }],
  "cdn.example.test": [{ address: "2606:4700::1111", family: 6 }],
  "mixed.example.test": [
    { address: "93.184.216.34", family: 4 },
    { address: "10.0.0.5", family: 4 },
  ],
  "metadata.example.test": [{ address: "169.254.169.254", family: 4 }],
  "mapped.example.test": [{ address: "::ffff:127.0.0.1", family: 6 }],
  "evil.example": [{ address: "93.184.216.35", family: 4 }],
  "empty.example.test": [],
};
type Response = Awaited<ReturnType<FetchTransport["request"]>>;
type Input = Parameters<FetchTransport["request"]>[0];
async function* chunks(...parts: Uint8Array[]) {
  for (const part of parts) yield part;
}
async function* stalled(...parts: Uint8Array[]) {
  for (const part of parts) yield part;
  await new Promise<never>(() => {});
}
const html = (
  body: AsyncIterable<Uint8Array>,
  headers: Record<string, string> = {},
): Response => ({
  status: 200,
  headers: { "content-type": "text/html; charset=UTF-8", ...headers },
  body,
});
const redirect = (location: string, status = 302): Response => ({
  status,
  headers: { location },
  body: chunks(),
});
function harness(
  respond: (input: Input, call: number) => Response | Promise<Response>,
  limits: Parameters<typeof allowlistFetcher>[0]["limits"] = {},
) {
  const requests: Input[] = [];
  const lookups: string[] = [];
  const fetcher = allowlistFetcher({
    async resolve(host) {
      lookups.push(host);
      const found = hosts[host];
      if (!found) throw new Error("ENOTFOUND");
      return found;
    },
    transport: {
      async request(input) {
        requests.push(input);
        return respond(input, requests.length);
      },
    },
    limits,
  });
  return { fetcher, requests, lookups };
}
const fails = (promise: Promise<unknown>, code: string, retryable: boolean) =>
  assert.rejects(
    promise,
    (error) =>
      error instanceof FetchError &&
      error.code === code &&
      error.retryable === retryable,
    code,
  );
const live = new AbortController().signal;

// No test depends on the interfaces of the machine it runs on: every test starts with none, and the
// cases that need some install their own table (see `withInterfaces`).
const realInterfaces = os.networkInterfaces;
beforeEach(() => {
  (os as { networkInterfaces: unknown }).networkInterfaces = () => ({});
});
afterEach(() => {
  (os as { networkInterfaces: unknown }).networkInterfaces = realInterfaces;
});
const text = (value: string) => new TextEncoder().encode(value);

test("fetches the exact URL, pins the validated address and decodes gzip and deflate", async () => {
  const original = text("<html>Annual results: gross margin 41%</html>");
  const encodings: [string, Uint8Array][] = [
    ["gzip", gzipSync(original)],
    ["x-gzip", gzipSync(original)],
    ["deflate", deflateSync(original)],
    ["identity", original],
  ];
  for (const [encoding, encoded] of encodings) {
    const { fetcher, requests } = harness(() =>
      html(
        chunks(encoded.slice(0, 7), encoded.slice(7)),
        encoding === "identity" ? {} : { "Content-Encoding": encoding },
      ),
    );
    const result = await fetcher.fetch(policy, live);
    assert.deepEqual(new Uint8Array(result.bytes), original, encoding);
    assert.equal(result.finalUrl, policy.exactUrl);
    assert.equal(result.mime, "text/html");
    assert.ok(result.observedAt instanceof Date);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.ip, "93.184.216.34");
    assert.equal(requests[0]!.family, 4);
    assert.equal(requests[0]!.url.href, policy.exactUrl);
    assert.ok(requests[0]!.signal instanceof AbortSignal);
    assert.equal(requests[0]!.timeoutMs, 15_000);
  }
});

test("accepts a body of exactly 10 MiB", async () => {
  const { fetcher } = harness(() =>
    html(chunks(...Array.from({ length: 10 }, () => new Uint8Array(MIB)))),
  );
  assert.equal((await fetcher.fetch(policy, live)).bytes.length, 10 * MIB);
});

test("a name that resolves to any private address is refused before any connection", async () => {
  for (const host of [
    "mixed.example.test",
    "metadata.example.test",
    "mapped.example.test",
  ]) {
    const { fetcher, requests } = harness(() => html(chunks()));
    await fails(
      fetcher.fetch({ ...policy, exactUrl: `https://${host}/q1.html` }, live),
      "PRIVATE_ADDRESS",
      false,
    );
    assert.equal(requests.length, 0, host);
  }
});

test("a lookup failure or an empty answer is a retryable DNS_FAILED", async () => {
  for (const host of ["unknown.example.test", "empty.example.test"]) {
    const { fetcher, requests } = harness(() => html(chunks()));
    await fails(
      fetcher.fetch({ ...policy, exactUrl: `https://${host}/` }, live),
      "DNS_FAILED",
      true,
    );
    assert.equal(requests.length, 0);
  }
});

test("a redirect outside the prefixes is refused before it is resolved", async () => {
  const { fetcher, requests, lookups } = harness(() =>
    redirect("https://evil.example/"),
  );
  await fails(fetcher.fetch(policy, live), "NOT_ALLOWLISTED", false);
  assert.equal(requests.length, 1);
  assert.deepEqual(lookups, ["ir.example.test"]);
});

test("a redirect into a host that resolves to the metadata address is refused", async () => {
  const withMetadata = {
    ...policy,
    redirectPrefixes: ["https://metadata.example.test/"],
  };
  const { fetcher, requests } = harness(() =>
    redirect("https://metadata.example.test/latest"),
  );
  await fails(fetcher.fetch(withMetadata, live), "PRIVATE_ADDRESS", false);
  assert.equal(requests.length, 1);
});

test("redirect targets that are IP literals, http or fragments are refused", async () => {
  const cases: [string, string][] = [
    ["https://169.254.169.254/files/", "IP_LITERAL"],
    ["http://cdn.example.test/files/a", "NOT_HTTPS"],
    ["https://cdn.example.test/files/a#top", "FRAGMENT"],
    ["https://user:pw@cdn.example.test/files/a", "CREDENTIALS"],
    ["https://cdn.example.test:8443/files/a", "PORT"],
    ["https://0177.0.0.1/files/", "IP_LITERAL"],
    ["https://127.0.0.1./files/", "IP_LITERAL"],
    // Dot segments are folded before the prefix check, so they cannot climb out of it.
    ["/files/../secret", "NOT_ALLOWLISTED"],
    ["https://cdn.example.test/files/%2e%2e/secret", "NOT_ALLOWLISTED"],
    ["https://cdn.example.test./files/a", "NOT_ALLOWLISTED"],
  ];
  for (const [location, code] of cases) {
    const { fetcher } = harness(() => redirect(location));
    await fails(fetcher.fetch(policy, live), code, false);
  }
});

test("follows at most three redirects, resolving relative Location values", async () => {
  const hops = (count: number) =>
    harness((_input, call) =>
      call <= count
        ? redirect(
            call === 1 ? "https://cdn.example.test/files/1" : `/files/${call}`,
            [301, 302, 307][call % 3],
          )
        : html(chunks(text("done"))),
    );
  const ok = hops(3);
  const result = await ok.fetcher.fetch(policy, live);
  assert.equal(result.finalUrl, "https://cdn.example.test/files/3");
  assert.equal(ok.requests.length, 4);
  assert.equal(ok.requests[1]!.ip, "2606:4700::1111");
  assert.equal(ok.requests[1]!.family, 6);

  const tooMany = hops(4);
  await fails(tooMany.fetcher.fetch(policy, live), "TOO_MANY_REDIRECTS", false);
  assert.equal(tooMany.requests.length, 4);

  const narrowed = harness(() => redirect("https://cdn.example.test/files/1"), {
    maxRedirects: 1,
  });
  await fails(
    narrowed.fetcher.fetch(policy, live),
    "TOO_MANY_REDIRECTS",
    false,
  );
  assert.equal(narrowed.requests.length, 2);
});

test("a redirect without a usable Location is an HTTP failure or BAD_REDIRECT", async () => {
  const bare = harness(() => ({ status: 302, headers: {}, body: chunks() }));
  await fails(bare.fetcher.fetch(policy, live), "HTTP_302", false);
  const broken = harness(() => redirect("https://[bad"));
  await fails(broken.fetcher.fetch(policy, live), "BAD_REDIRECT", false);
});

test("rejects a raw body of 10 MiB + 1 byte", async () => {
  const { fetcher } = harness(() =>
    html(
      chunks(
        ...Array.from({ length: 10 }, () => new Uint8Array(MIB)),
        new Uint8Array(1),
      ),
    ),
  );
  await fails(fetcher.fetch(policy, live), "TOO_LARGE", false);
});

test("rejects an oversize Content-Length without reading the body", async () => {
  let read = false;
  const { fetcher } = harness(() =>
    html(
      (async function* () {
        read = true;
        yield text("x");
      })(),
      { "content-length": String(10 * MIB + 1) },
    ),
  );
  await fails(fetcher.fetch(policy, live), "TOO_LARGE", false);
  assert.equal(read, false);
});

test("a gzip bomb is cut off at 10 MiB of decoded bytes", async () => {
  for (const [encoding, encoded] of [
    ["gzip", gzipSync(new Uint8Array(20 * MIB))],
    ["deflate", deflateSync(new Uint8Array(20 * MIB))],
  ] as const) {
    assert.ok(encoded.length < 100 * 1024, `${encoding} fixture is small`);
    const { fetcher } = harness(() =>
      html(chunks(encoded), { "content-encoding": encoding }),
    );
    await fails(fetcher.fetch(policy, live), "TOO_LARGE", false);
  }
});

test("a corrupt or unsupported content encoding is a non-retryable failure", async () => {
  const corrupt = harness(() =>
    html(chunks(text("this is not gzip data at all")), {
      "content-encoding": "gzip",
    }),
  );
  await fails(corrupt.fetcher.fetch(policy, live), "DECODE_FAILED", false);
  const unknown = harness(() =>
    html(chunks(text("x")), { "content-encoding": "compress" }),
  );
  await fails(
    unknown.fetcher.fetch(policy, live),
    "UNSUPPORTED_ENCODING",
    false,
  );
});

test("rejects MIME types outside the reviewed list", async () => {
  for (const type of [
    "application/zip",
    "application/octet-stream",
    "text/html-evil",
    "",
  ]) {
    let read = false;
    const { fetcher } = harness(() => ({
      status: 200,
      headers: type ? { "content-type": type } : {},
      body: (async function* () {
        read = true;
        yield text("x");
      })(),
    }));
    await fails(fetcher.fetch(policy, live), "MIME_NOT_ALLOWED", false);
    assert.equal(read, false, type);
  }
  const upper = harness(() =>
    html(chunks(text("%PDF")), { "content-type": "Application/PDF ; q=1" }),
  );
  assert.equal(
    (await upper.fetcher.fetch(policy, live)).mime,
    "application/pdf",
  );
});

test("an empty 200 body is refused", async () => {
  const { fetcher } = harness(() => html(chunks()));
  await fails(fetcher.fetch(policy, live), "EMPTY_BODY", false);
});

test("HTTP statuses map to retryable or permanent failures", async () => {
  const table: [number, boolean][] = [
    [500, true],
    [503, true],
    [429, true],
    [404, false],
    [403, false],
    [304, false],
  ];
  for (const [status, retryable] of table) {
    const { fetcher } = harness(() => ({
      status,
      headers: {},
      body: chunks(),
    }));
    await fails(fetcher.fetch(policy, live), `HTTP_${status}`, retryable);
  }
});

test("transport failures are retryable, certificate failures are not", async () => {
  const reset = harness(() => {
    throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  });
  await fails(reset.fetcher.fetch(policy, live), "NETWORK_ERROR", true);
  const midBody = harness(() =>
    html(
      (async function* () {
        yield text("part");
        throw new Error("aborted");
      })(),
    ),
  );
  await fails(midBody.fetcher.fetch(policy, live), "NETWORK_ERROR", true);
  const certificate = harness(() => {
    throw Object.assign(new Error("certificate has expired"), {
      code: "CERT_HAS_EXPIRED",
    });
  });
  await fails(certificate.fetcher.fetch(policy, live), "TLS_FAILED", false);
});

test("the total timeout stops a stalled body", async () => {
  const { fetcher } = harness(() => html(stalled(text("part"))), {
    totalTimeoutMs: 40,
    requestTimeoutMs: 5_000,
  });
  await fails(fetcher.fetch(policy, live), "TIMEOUT", true);
});

test("the per-request timeout stops a transport that never answers", async () => {
  const { fetcher } = harness(() => new Promise<Response>(() => {}), {
    requestTimeoutMs: 40,
    totalTimeoutMs: 5_000,
  });
  await fails(fetcher.fetch(policy, live), "TIMEOUT", true);
});

test("the total timeout also spans redirects", async () => {
  const { fetcher } = harness(
    (_input, call) =>
      call === 1
        ? redirect("https://cdn.example.test/files/1")
        : new Promise<Response>(() => {}),
    { totalTimeoutMs: 40, requestTimeoutMs: 5_000 },
  );
  await fails(fetcher.fetch(policy, live), "TIMEOUT", true);
});

test("the caller's abort signal wins and the request signal is aborted afterwards", async () => {
  const controller = new AbortController();
  const { fetcher, requests } = harness(() => {
    queueMicrotask(() => controller.abort(new Error("JOB_CANCELLED")));
    return html(stalled(text("part")));
  });
  await assert.rejects(
    fetcher.fetch(policy, controller.signal),
    /JOB_CANCELLED/,
  );
  assert.equal(requests[0]!.signal.aborted, true);
  const before = harness(() => html(chunks(text("x"))));
  const gone = new AbortController();
  gone.abort(new Error("ALREADY_CANCELLED"));
  await assert.rejects(
    before.fetcher.fetch(policy, gone.signal),
    /ALREADY_CANCELLED/,
  );
  assert.equal(before.requests.length, 0);
});

test("the transport signal is aborted once a request has finished", async () => {
  const { fetcher, requests } = harness(() => html(chunks(text("ok"))));
  await fetcher.fetch(policy, live);
  assert.equal(requests[0]!.signal.aborted, true);
});

test("httpsRequestOptions pins the connection to the validated address", async () => {
  const url = new URL("https://ir.example.test/reports/q1.html?lang=en");
  const options = httpsRequestOptions({
    ip: "93.184.216.34",
    family: 4,
    url,
  });
  assert.equal(options.servername, "ir.example.test");
  assert.equal(options.hostname, "ir.example.test");
  assert.equal(options.port, 443);
  assert.equal(options.method, "GET");
  assert.equal(options.path, "/reports/q1.html?lang=en");
  assert.equal(options.agent, false);
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(
    (options.headers as Record<string, string>)["Host"],
    "ir.example.test",
  );
  const lookup = options.lookup!;
  const one = new Promise((resolve) =>
    lookup("attacker-chosen.example", {}, (error, address, family) =>
      resolve({ error, address, family }),
    ),
  );
  assert.deepEqual(await one, {
    error: null,
    address: "93.184.216.34",
    family: 4,
  });
  const all = new Promise((resolve) =>
    lookup("attacker-chosen.example", { all: true }, (error, addresses) =>
      resolve({ error, addresses }),
    ),
  );
  assert.deepEqual(await all, {
    error: null,
    addresses: [{ address: "93.184.216.34", family: 4 }],
  });
});

test("httpsRequestOptions pins IPv6 addresses and sets the Host header from the URL", async () => {
  const options = httpsRequestOptions({
    ip: "2606:4700::1111",
    family: 6,
    url: new URL("https://cdn.example.test:443/files/a"),
  });
  assert.equal(options.servername, "cdn.example.test");
  assert.equal(
    (options.headers as Record<string, string>)["Host"],
    "cdn.example.test",
  );
  const answer = await new Promise((resolve) =>
    options.lookup!("x", {}, (error, address, family) =>
      resolve({ error, address, family }),
    ),
  );
  assert.deepEqual(answer, {
    error: null,
    address: "2606:4700::1111",
    family: 6,
  });
});

// A stand-in for node:https that records what the transport asked of the request.
function fakeHttps() {
  const state: {
    idleMs?: number;
    onIdle?: () => void;
    destroyedWith?: unknown;
    answer?: (response: PassThrough) => void;
    response?: PassThrough;
    request?: EventEmitter;
  } = {};
  const request = (_options: unknown, callback: (response: never) => void) => {
    const fake = Object.assign(new EventEmitter(), {
      setTimeout(ms: number, onIdle: () => void) {
        state.idleMs = ms;
        state.onIdle = onIdle;
        return fake;
      },
      end() {
        if (!state.answer) return;
        const response = Object.assign(new PassThrough(), {
          statusCode: 200,
          headers: { "content-type": "text/html" },
        });
        state.response = response;
        state.answer(response);
        callback(response as never);
      },
      destroy(error: unknown) {
        state.destroyedWith = error;
        // Like node:http: before the response the request errors; after it the response is aborted.
        if (state.response) state.response.destroy(new Error("aborted"));
        else queueMicrotask(() => fake.emit("error", error));
        return fake;
      },
    });
    state.request = fake;
    return fake;
  };
  return { state, request: request as unknown as typeof https.request };
}
const transportInput = (timeoutMs: number) => ({
  ip: "93.184.216.34",
  family: 4 as const,
  url: new URL("https://ir.example.test/q1.html"),
  signal: new AbortController().signal,
  timeoutMs,
});

test("an idle socket before the response surfaces as a retryable TIMEOUT", async () => {
  const { state, request } = fakeHttps();
  const pending = httpsTransport({ request }).request(transportInput(1234));
  assert.equal(state.idleMs, 1234);
  state.onIdle!();
  await fails(pending, "TIMEOUT", true);
});

test("an idle socket while the body is streaming surfaces as a retryable TIMEOUT", async () => {
  const { state, request } = fakeHttps();
  state.answer = (response) => {
    response.write("part");
  };
  const response = await httpsTransport({ request }).request(
    transportInput(500),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers["content-type"], "text/html");
  const iterator = response.body[Symbol.asyncIterator]();
  assert.equal(Buffer.from((await iterator.next()).value!).toString(), "part");
  const next = iterator.next();
  state.onIdle!();
  await fails(next, "TIMEOUT", true);
});

test("a socket error that is not the idle timer is passed through untouched", async () => {
  const { state, request } = fakeHttps();
  const pending = httpsTransport({ request }).request(transportInput(500));
  const reset = Object.assign(new Error("socket hang up"), {
    code: "ECONNRESET",
  });
  state.request!.emit("error", reset);
  await assert.rejects(pending, (error) => error === reset);
});

test("through the fetcher, an idle socket is a retryable TIMEOUT, not NETWORK_ERROR", async () => {
  const { state, request } = fakeHttps();
  const fetcher = allowlistFetcher({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: httpsTransport({ request }),
  });
  const result = fetcher.fetch(policy, live);
  await new Promise((resolve) => setImmediate(resolve));
  state.onIdle!();
  await fails(result, "TIMEOUT", true);
});

// -- Hardening (issue #102): brotli, local subnets, extra ranges and the default resolver -----

const text8 = (value: string) => new TextEncoder().encode(value);
const ok = () => html(chunks(text8("<html>ok</html>")));

test("br is not advertised and a br response is refused before its body is read", async () => {
  const accept = (
    httpsRequestOptions({
      ip: "93.184.216.34",
      family: 4,
      url: new URL("https://ir.example.test/q1.html"),
    }).headers as Record<string, string>
  )["Accept-Encoding"]!;
  assert.deepEqual(
    accept.split(",").map((value) => value.trim()),
    ["gzip", "deflate"],
  );
  let read = false;
  const { fetcher } = harness(() =>
    html(
      (async function* () {
        read = true;
        yield brotliCompressSync(text8("x"));
      })(),
      { "content-encoding": "br" },
    ),
  );
  await fails(fetcher.fetch(policy, live), "UNSUPPORTED_ENCODING", false);
  assert.equal(read, false, "a br body is never decoded");
});

function withInterfaces<T>(
  table: Record<string, { address: string; cidr: string | null; family: string }[]>,
  run: () => Promise<T>,
) {
  const saved = os.networkInterfaces;
  (os as { networkInterfaces: unknown }).networkInterfaces = () => table;
  return run().finally(
    () => ((os as { networkInterfaces: unknown }).networkInterfaces = saved),
  );
}
function fetcherFor(
  address: string,
  family: 4 | 6,
  extra: { extraBlockedRanges?: string[] } = {},
) {
  const reached: string[] = [];
  const fetcher = allowlistFetcher({
    resolve: async () => [{ address, family }],
    transport: {
      async request(input) {
        reached.push(input.ip);
        return ok();
      },
    },
    ...extra,
  });
  return { fetcher, reached };
}

test("an address inside a subnet of one of this machine's interfaces is refused", async () => {
  const eth = (cidr: string, family: string) => ({ address: "x", cidr, family });
  const open = fetcherFor("93.184.216.34", 4);
  assert.equal((await open.fetcher.fetch(policy, live)).mime, "text/html");
  await withInterfaces({ eth0: [eth("93.184.216.5/24", "IPv4")] }, async () => {
    const { fetcher, reached } = fetcherFor("93.184.216.34", 4);
    await fails(fetcher.fetch(policy, live), "PRIVATE_ADDRESS", false);
    // The mapped, NAT64 and IPv4-compatible spellings of the same address are judged as that address.
    for (const address of [
      "::ffff:93.184.216.34",
      "64:ff9b::5db8:d822",
      "::5db8:d822",
    ]) {
      const v6 = fetcherFor(address, 6);
      await fails(v6.fetcher.fetch(policy, live), "PRIVATE_ADDRESS", false);
      assert.deepEqual(v6.reached, [], address);
    }
    assert.deepEqual(reached, []);
    const other = fetcherFor("93.184.217.34", 4);
    assert.equal((await other.fetcher.fetch(policy, live)).mime, "text/html");
  });
  await withInterfaces(
    { eth0: [eth("2606:4700::1/64", "IPv6"), eth("garbage", "IPv4"), { address: "y", cidr: null, family: "IPv4" }] },
    async () => {
      const { fetcher } = fetcherFor("2606:4700::1111", 6);
      await fails(fetcher.fetch(policy, live), "PRIVATE_ADDRESS", false);
    },
  );
  await withInterfaces({ eth0: [eth("93.184.216.5/24", "IPv4")] }, async () => {
    assert.deepEqual(localSubnetCidrs(), ["93.184.216.5/24"]);
  });
  const saved = os.networkInterfaces;
  (os as { networkInterfaces: unknown }).networkInterfaces = () => {
    throw new Error("no interface list");
  };
  try {
    assert.deepEqual(localSubnetCidrs(), []);
    assert.equal((await open.fetcher.fetch(policy, live)).mime, "text/html");
  } finally {
    (os as { networkInterfaces: unknown }).networkInterfaces = saved;
  }
});

test("extraBlockedRanges refuses the listed ranges in every form of the address", async () => {
  const outcome = async (range: string, address: string, family: 4 | 6) => {
    const { fetcher, reached } = fetcherFor(address, family, {
      extraBlockedRanges: [range],
    });
    try {
      await fetcher.fetch(policy, live);
      return { refused: false, reached };
    } catch (error) {
      assert.ok(error instanceof FetchError && error.code === "PRIVATE_ADDRESS");
      assert.equal(error.retryable, false);
      return { refused: true, reached };
    }
  };
  for (const [range, address, family] of [
    ["93.184.216.0/24", "93.184.216.7", 4],
    ["93.184.216.0/24", "::ffff:93.184.216.7", 6],
    ["93.184.216.0/24", "64:ff9b::5db8:d807", 6],
    ["93.184.216.0/24", "::5db8:d807", 6],
    ["::ffff:93.184.216.0/120", "93.184.216.7", 4],
    ["::ffff:5db8:d800/120", "93.184.216.7", 4],
    ["::ffff:93.184.216.0/120", "::ffff:93.184.216.7", 6],
    ["2606:4700::/32", "2606:4700::1111", 6],
    ["64:ff9b::/96", "64:ff9b::5db8:d807", 6],
  ] as const) {
    const result = await outcome(range, address, family);
    assert.equal(result.refused, true, `${range} vs ${address}`);
    assert.deepEqual(result.reached, []);
  }
  for (const [range, address, family] of [
    ["93.184.216.0/24", "93.184.217.7", 4],
    ["::ffff:93.184.216.0/120", "93.184.217.7", 4],
    ["2606:4700::/32", "2606:4701::1111", 6],
    // NAT64 and IPv4-compatible ranges stay IPv6, so a /96 range is not every IPv4 address.
    ["64:ff9b::/96", "93.184.216.7", 4],
    ["::/96", "93.184.216.7", 4],
  ] as const)
    assert.equal(
      (await outcome(range, address, family)).refused,
      false,
      `${range} vs ${address}`,
    );
  // A mapped /96 range is the whole IPv4 space.
  assert.equal((await outcome("::ffff:0:0/96", "93.184.216.7", 4)).refused, true);
  assert.throws(
    () => allowlistFetcher({ extraBlockedRanges: ["10.0.0.0/33"] }),
    RangeError,
  );
  assert.throws(
    () => allowlistFetcher({ extraBlockedRanges: ["not a range"] }),
    RangeError,
  );
  assert.throws(
    () => allowlistFetcher({ extraBlockedRanges: ["2606:4700::/129"] }),
    RangeError,
  );
});

test("NAT64 under a network-specific prefix passes unless the prefix's forms of the private ranges are listed", async () => {
  // 2606:4700:64::/96 stands in for an operator's own NAT64 prefix; 10.0.0.5 is 0a00:0005.
  const internal = "2606:4700:64::a00:5";
  const unlisted = fetcherFor(internal, 6);
  assert.equal((await unlisted.fetcher.fetch(policy, live)).mime, "text/html");
  assert.deepEqual(unlisted.reached, [internal], "the gap: nothing refuses it by default");
  const listed = (address: string) =>
    fetcherFor(address, 6, {
      extraBlockedRanges: ["2606:4700:64::10.0.0.0/104", "2606:4700:64::192.168.0.0/112"],
    });
  for (const address of [internal, "2606:4700:64::c0a8:101"]) {
    const { fetcher, reached } = listed(address);
    await fails(fetcher.fetch(policy, live), "PRIVATE_ADDRESS", false);
    assert.deepEqual(reached, [], address);
  }
  const outside = listed("2606:4700:64::808:808");
  assert.equal((await outside.fetcher.fetch(policy, live)).mime, "text/html");
});

/** A stand-in for dns.Resolver: records what was asked, answers from a table, and can be cancelled. */
function fakeResolver(
  table: Record<string, { v4?: string[] | string; v6?: string[] | string }>,
) {
  const calls: string[] = [];
  const created: { timeout?: number; tries?: number }[] = [];
  const cancelled: string[] = [];
  const stoppers: (() => void)[] = [];
  class FakeResolver {
    constructor(options?: { timeout?: number; tries?: number }) {
      created.push(options ?? {});
    }
    private answer(kind: "v4" | "v6", host: string): Promise<string[]> {
      calls.push(`${kind}:${host}`);
      const found = table[host]?.[kind];
      if (found === undefined)
        return Promise.reject(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }));
      if (found === "HANG") return new Promise<string[]>(() => {});
      if (found === "HANG_UNTIL_CANCEL")
        return new Promise<string[]>((_resolve, reject) => {
          stoppers.push(() =>
            reject(Object.assign(new Error("ECANCELLED"), { code: "ECANCELLED" })),
          );
        });
      if (typeof found === "string")
        return Promise.reject(Object.assign(new Error(found), { code: found }));
      return Promise.resolve(found);
    }
    resolve4(host: string) {
      return this.answer("v4", host);
    }
    resolve6(host: string) {
      return this.answer("v6", host);
    }
    cancel() {
      cancelled.push("cancel");
      for (const stop of stoppers.splice(0)) stop();
    }
  }
  const saved = dns.Resolver;
  const savedLookup = dns.lookup;
  const lookups: string[] = [];
  (dns as { Resolver: unknown }).Resolver = FakeResolver;
  (dns as { lookup: unknown }).lookup = async (host: string) => {
    lookups.push(host);
    throw new Error("dns.lookup must not be used");
  };
  return {
    calls,
    created,
    cancelled,
    lookups,
    restore: () => {
      (dns as { Resolver: unknown }).Resolver = saved;
      (dns as { lookup: unknown }).lookup = savedLookup;
    },
  };
}
const noResolve = (requests: Input[] = []) => ({
  async request(input: Input) {
    requests.push(input);
    return ok();
  },
});

test("the default resolver is c-ares: A and AAAA together, bounded, never dns.lookup", async () => {
  const fake = fakeResolver({
    "ir.example.test": { v4: ["93.184.216.34"], v6: ["2606:4700::1111"] },
    "v4only.example.test": { v4: ["93.184.216.35"], v6: "ENODATA" },
    "down.example.test": { v4: "ECONNREFUSED", v6: "ECONNREFUSED" },
  });
  try {
    const requests: Input[] = [];
    const fetcher = allowlistFetcher({ transport: noResolve(requests) });
    assert.equal((await fetcher.fetch(policy, live)).mime, "text/html");
    assert.equal(requests[0]!.ip, "93.184.216.34", "the first answer is judged and used");
    await fetcher.fetch({ ...policy, exactUrl: "https://v4only.example.test/" }, live);
    assert.deepEqual(fake.calls, [
      "v4:ir.example.test",
      "v6:ir.example.test",
      "v4:v4only.example.test",
      "v6:v4only.example.test",
    ]);
    assert.deepEqual(
      fake.created,
      [{ timeout: 2000, tries: 2 }, { timeout: 2000, tries: 2 }],
      "one resolver per lookup",
    );
    await fails(
      fetcher.fetch({ ...policy, exactUrl: "https://unknown.example.test/" }, live),
      "DNS_FAILED",
      true,
    );
    await fails(
      fetcher.fetch({ ...policy, exactUrl: "https://down.example.test/" }, live),
      "DNS_FAILED",
      true,
    );
    assert.deepEqual(fake.lookups, [], "dns.lookup was never called");
  } finally {
    fake.restore();
  }
});

test("an abort cancels the default resolver, and a silent record type costs the 300 ms delay, not the timeout", async () => {
  const fake = fakeResolver({
    "hang.example.test": { v4: "HANG", v6: "HANG" },
    "slow6.example.test": { v4: ["93.184.216.34"], v6: "HANG_UNTIL_CANCEL" },
    "late.example.test": { v4: "HANG_UNTIL_CANCEL", v6: ["2606:4700::1111"] },
  });
  try {
    const stuck = allowlistFetcher({
      transport: noResolve(),
      limits: { requestTimeoutMs: 30 },
    });
    await fails(
      stuck.fetch({ ...policy, exactUrl: "https://hang.example.test/" }, live),
      "TIMEOUT",
      true,
    );
    assert.deepEqual(fake.cancelled, ["cancel"], "the abort cancelled the resolver");
    fake.cancelled.length = 0;
    const requests: Input[] = [];
    const fetcher = allowlistFetcher({ transport: noResolve(requests) });
    const started = performance.now();
    await fetcher.fetch({ ...policy, exactUrl: "https://slow6.example.test/" }, live);
    await fetcher.fetch({ ...policy, exactUrl: "https://late.example.test/" }, live);
    assert.ok(performance.now() - started < 1500);
    assert.deepEqual(requests.map((r) => r.ip), ["93.184.216.34", "2606:4700::1111"]);
    assert.ok(fake.cancelled.length >= 2, "the lookup was cancelled when the delay ended");
  } finally {
    fake.restore();
  }
});

test("an injected resolver still replaces the default and is given the request's signal", async () => {
  const seen: (AbortSignal | undefined)[] = [];
  const fetcher = allowlistFetcher({
    resolve: async (_host, signal) => {
      seen.push(signal);
      return [{ address: "93.184.216.34", family: 4 }];
    },
    transport: noResolve(),
  });
  await fetcher.fetch(policy, live);
  assert.ok(seen[0] instanceof AbortSignal);
});

// -- Hardening round 2 (issue #102): redirects into blocked ranges, and the post-connect check --

test("a redirect whose next hop resolves into extraBlockedRanges or a local subnet is refused", async () => {
  // 151.101.1.77 is public and outside every built-in block, so only the two rules under test can stop it.
  const hops: Record<string, string> = {
    "ir.example.test": "93.184.216.34",
    "internal.example.test": "151.101.1.77",
  };
  const make = (extra: string[]) => {
    const reached: string[] = [];
    const fetcher = allowlistFetcher({
      resolve: async (host) => [{ address: hops[host]!, family: 4 }],
      transport: {
        async request(input) {
          reached.push(input.url.hostname);
          return reached.length === 1
            ? redirect("https://internal.example.test/secret")
            : ok();
        },
      },
      extraBlockedRanges: extra,
    });
    return { fetcher, reached };
  };
  const open = { ...policy, redirectPrefixes: ["https://internal.example.test/"] };
  // With neither rule, the second hop is sent: the two cases below stop it for their rule alone.
  const neither = make([]);
  assert.equal((await neither.fetcher.fetch(open, live)).mime, "text/html");
  assert.deepEqual(neither.reached, ["ir.example.test", "internal.example.test"]);
  // Hop 1 is public; hop 2 is in an extra range: one request reached the transport, not two.
  const extra = make(["151.101.0.0/16"]);
  await fails(extra.fetcher.fetch(open, live), "PRIVATE_ADDRESS", false);
  assert.deepEqual(extra.reached, ["ir.example.test"]);
  // The same, with hop 2 inside a subnet of one of this machine's interfaces.
  await withInterfaces(
    { eth0: [{ address: "x", cidr: "151.101.1.1/24", family: "IPv4" }] },
    async () => {
      const local = make([]);
      await fails(local.fetcher.fetch(open, live), "PRIVATE_ADDRESS", false);
      assert.deepEqual(local.reached, ["ir.example.test"]);
    },
  );
});

// A stand-in for node:https that connects to `remote`, then answers 200 unless it was destroyed.
function socketHttps(
  remote: string | undefined,
  mode: "connected" | "connecting",
  beforeSocket?: () => void,
) {
  const destroyed: unknown[] = [];
  const request = (_options: unknown, callback: (response: never) => void) => {
    const fake = Object.assign(new EventEmitter(), {
      setTimeout: () => fake,
      end() {
        beforeSocket?.();
        const socket = Object.assign(new EventEmitter(), {
          remoteAddress: remote,
          connecting: mode === "connecting",
        });
        fake.emit("socket", socket);
        if (mode === "connecting")
          queueMicrotask(() => {
            socket.connecting = false;
            socket.emit("connect");
          });
        setImmediate(() => {
          if (destroyed.length) return;
          const response = Object.assign(new PassThrough(), {
            statusCode: 200,
            headers: { "content-type": "text/html" },
          });
          response.end("<html>ok</html>");
          callback(response as never);
        });
      },
      destroy(error: unknown) {
        destroyed.push(error);
        queueMicrotask(() => fake.emit("error", error));
        return fake;
      },
    });
    return fake;
  };
  return { request: request as unknown as typeof https.request, destroyed };
}

test("a socket that does not end at the pinned address, or at a blocked one, is destroyed as PRIVATE_ADDRESS", async () => {
  const pinned = (remote: string | undefined, mode: "connected" | "connecting", refuse?: (address: string) => boolean) => {
    const fake = socketHttps(remote, mode);
    const transport = httpsTransport({ request: fake.request, ...(refuse ? { refuse } : {}) });
    return { fake, result: transport.request(transportInput(500)) };
  };
  for (const mode of ["connected", "connecting"] as const) {
    // Another public address, a private one, a mapped private one, no address and a garbled one.
    for (const remote of ["93.184.216.99", "10.0.0.5", "::ffff:10.0.0.5", undefined, "garbage"]) {
      const { fake, result } = pinned(remote, mode);
      await fails(result, "PRIVATE_ADDRESS", false);
      assert.equal(fake.destroyed.length, 1, `${mode} ${remote}`);
    }
    // The pinned address itself passes, unless the fetcher's own rules (extra ranges, local subnets) refuse it.
    const same = pinned("93.184.216.34", mode);
    assert.equal((await same.result).status, 200);
    assert.deepEqual(same.fake.destroyed, []);
    const blocked = pinned("93.184.216.34", mode, () => true);
    await fails(blocked.result, "PRIVATE_ADDRESS", false);
    assert.equal(blocked.fake.destroyed.length, 1);
  }
  // The same address in another spelling is the same address.
  const fake = socketHttps("2606:4700:0:0:0:0:0:1111", "connected");
  const response = await httpsTransport({ request: fake.request }).request({
    ...transportInput(500),
    ip: "2606:4700::1111",
    family: 6,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(fake.destroyed, []);
});

test("the default transport applies the local subnets to the connected socket", async () => {
  const saved = https.request;
  try {
    const fetcherFor = () =>
      allowlistFetcher({
        resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      });
    // The name resolved to a public address and the socket ended there: the fetch succeeds.
    const open = socketHttps("93.184.216.34", "connected");
    (https as { request: unknown }).request = open.request;
    assert.equal((await fetcherFor().fetch(policy, live)).mime, "text/html");
    assert.deepEqual(open.destroyed, []);
    // The peer is the pinned address, as the preflight check saw it. The interface subnet appears after
    // that check and before the socket event, so only the rule passed to the transport can refuse it.
    const rebound = socketHttps("93.184.216.34", "connected", () => {
      (os as { networkInterfaces: unknown }).networkInterfaces = () => ({
        eth0: [{ address: "x", cidr: "93.184.216.5/24", family: "IPv4" }],
      });
    });
    (https as { request: unknown }).request = rebound.request;
    await fails(fetcherFor().fetch(policy, live), "PRIVATE_ADDRESS", false);
    assert.equal(rebound.destroyed.length, 1);
  } finally {
    (https as { request: unknown }).request = saved;
  }
});

// -- Review round (PR #105): address fallback and the exact peer comparison --

test("a connection that fails before any response is retried on the next validated address of the same answer", async () => {
  const answer = [
    { address: "93.184.216.34", family: 4 as const },
    { address: "2606:4700::1111", family: 6 as const },
    { address: "93.184.216.40", family: 4 as const },
  ];
  const make = (
    respond: (input: Input, call: number) => Response | Promise<Response>,
    resolved: { address: string; family: 4 | 6 }[] = answer,
    limits: Parameters<typeof allowlistFetcher>[0]["limits"] = {},
  ) => {
    const requests: Input[] = [];
    const fetcher = allowlistFetcher({
      resolve: async () => resolved,
      transport: {
        async request(input) {
          requests.push(input);
          return respond(input, requests.length);
        },
      },
      limits,
    });
    return { fetcher, requests };
  };
  const connectFailure = (code: string) =>
    Object.assign(new Error(code), { code });
  // A connect failure on the first address moves to the next, in the order of the answer.
  for (const code of ["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "EADDRNOTAVAIL", "ETIMEDOUT"]) {
    const { fetcher, requests } = make((_input, call) => {
      if (call === 1) throw connectFailure(code);
      return ok();
    });
    assert.equal((await fetcher.fetch(policy, live)).mime, "text/html", code);
    assert.deepEqual(
      requests.map((r) => [r.ip, r.family]),
      [["93.184.216.34", 4], ["2606:4700::1111", 6]],
      code,
    );
  }
  // Every address failing is one retryable NETWORK_ERROR, after one attempt per address.
  const down = make(() => {
    throw connectFailure("ECONNREFUSED");
  });
  await fails(down.fetcher.fetch(policy, live), "NETWORK_ERROR", true);
  assert.deepEqual(down.requests.map((r) => r.ip), answer.map((a) => a.address));
  // An address that is refused poisons the answer before the first connection, as before.
  const poisoned = make(() => ok(), [...answer, { address: "10.0.0.5", family: 4 }]);
  await fails(poisoned.fetcher.fetch(policy, live), "PRIVATE_ADDRESS", false);
  assert.deepEqual(poisoned.requests, []);
  // Never after a response: an HTTP error status, a redirect or a body failure stays with that address.
  const unavailable = make(() => ({ status: 503, headers: {}, body: chunks() }));
  await fails(unavailable.fetcher.fetch(policy, live), "HTTP_503", true);
  assert.equal(unavailable.requests.length, 1);
  const midBody = make(() =>
    html(
      (async function* () {
        throw connectFailure("ECONNREFUSED");
      })(),
    ),
  );
  await fails(midBody.fetcher.fetch(policy, live), "NETWORK_ERROR", true);
  assert.equal(midBody.requests.length, 1);
  // Only a failure to connect moves on: a reset, a certificate failure, a refused socket or an unknown error do not.
  for (const [error, code, retryable] of [
    [connectFailure("ECONNRESET"), "NETWORK_ERROR", true],
    [connectFailure("CERT_HAS_EXPIRED"), "TLS_FAILED", false],
    [new FetchError("PRIVATE_ADDRESS", false), "PRIVATE_ADDRESS", false],
    [new Error("boom"), "NETWORK_ERROR", true],
  ] as const) {
    const stopped = make(() => {
      throw error;
    });
    await fails(stopped.fetcher.fetch(policy, live), code, retryable);
    assert.equal(stopped.requests.length, 1, code);
  }
  // The attempts share the request's deadline: a stalled first address is a TIMEOUT, not a reason to try another.
  const stalledFirst = make(
    ({ signal }) =>
      new Promise<Response>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      ),
    answer,
    { requestTimeoutMs: 30 },
  );
  await fails(stalledFirst.fetcher.fetch(policy, live), "TIMEOUT", true);
  assert.equal(stalledFirst.requests.length, 1);
  // A caller's abort between two attempts stops them.
  const caller = new AbortController();
  const aborted = make((_input, call) => {
    if (call === 1) {
      caller.abort(new FetchError("CANCELLED", false));
      throw connectFailure("ECONNREFUSED");
    }
    return ok();
  });
  await assert.rejects(aborted.fetcher.fetch(policy, caller.signal), (e) => e instanceof FetchError && e.code === "CANCELLED");
  assert.equal(aborted.requests.length, 1);
  // Each hop of a redirect chain starts again from the first address of its own answer.
  const hopsSeen: string[] = [];
  const chain = allowlistFetcher({
    resolve: async (host) => hosts[host]!,
    transport: {
      async request(input) {
        hopsSeen.push(`${input.url.hostname} ${input.ip}`);
        if (input.url.hostname === "ir.example.test" && hopsSeen.length === 1)
          return redirect("https://cdn.example.test/files/a");
        if (input.url.hostname === "cdn.example.test" && hopsSeen.length === 2)
          throw connectFailure("ECONNREFUSED");
        return ok();
      },
    },
  });
  await fails(chain.fetch(policy, live), "NETWORK_ERROR", true);
  assert.deepEqual(hopsSeen, ["ir.example.test 93.184.216.34", "cdn.example.test 2606:4700::1111"]);
});

test("the pinned address is compared by its full value, not by the range it falls in", async () => {
  const peer = async (pin: string, family: 4 | 6, remote: string) => {
    const fake = socketHttps(remote, "connected");
    const transport = httpsTransport({ request: fake.request });
    const input = { ...transportInput(500), ip: pin, family };
    try {
      assert.equal((await transport.request(input)).status, 200);
      assert.deepEqual(fake.destroyed, [], `${pin} ~ ${remote}`);
      return true;
    } catch (error) {
      assert.ok(error instanceof FetchError && error.code === "PRIVATE_ADDRESS" && !error.retryable);
      assert.equal(fake.destroyed.length, 1);
      return false;
    }
  };
  // A mapped pin is not a NAT64 peer that embeds the same IPv4 address, nor an IPv4-compatible one.
  assert.equal(await peer("::ffff:8.8.8.8", 6, "64:ff9b::808:808"), false);
  assert.equal(await peer("::ffff:8.8.8.8", 6, "::808:808"), false);
  assert.equal(await peer("64:ff9b::808:808", 6, "::ffff:8.8.8.8"), false);
  assert.equal(await peer("64:ff9b::808:808", 6, "::ffff:808:808"), false);
  // Another spelling of the same address is the same address.
  assert.equal(await peer("::ffff:8.8.8.8", 6, "::ffff:808:808"), true);
  assert.equal(await peer("::ffff:808:808", 6, "::ffff:8.8.8.8"), true);
  assert.equal(await peer("64:ff9b::808:808", 6, "64:ff9b:0:0:0:0:808:808"), true);
  assert.equal(await peer("2606:4700::1111", 6, "2606:4700:0:0:0:0:0:1111"), true);
  assert.equal(await peer("2606:4700::1111", 6, "2606:4700::1112"), false);
  // An IPv4 pin is that IPv4 address as the socket reports it. A socket opened for an IPv4 address
  // reports it unmapped, so the mapped spelling of it, or any other family, is a different peer.
  assert.equal(await peer("8.8.8.8", 4, "8.8.8.8"), true);
  assert.equal(await peer("8.8.8.8", 4, "8.8.4.4"), false);
  assert.equal(await peer("8.8.8.8", 4, "::ffff:8.8.8.8"), false);
  assert.equal(await peer("8.8.8.8", 4, "64:ff9b::808:808"), false);
  assert.equal(await peer("8.8.8.8", 4, "garbage/8"), false);
});
