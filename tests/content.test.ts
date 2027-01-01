import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { keccak256 } from "viem";
import { createBlinkClient } from "../packages/client/src/index.js";
import {
  CONTENT_MAX_BODY_BYTES,
  CONTENT_MAX_BYTES,
  ApiError,
  apiContracts,
  parseMarketSpec,
} from "../packages/schemas/src/index.js";
import { createContentService } from "../packages/application/src/content.js";
import {
  PUBLIC_ORIGIN,
  addresses,
  offchainFixture,
  marketFor,
} from "./helpers/offchain-fixture.js";

const uploadContract = apiContracts.find(
  (c) => c.method === "POST" && c.path === "/v1/content",
)!;
const spec = (suggestionId?: string) => ({
  schema: "blink.market-spec/0.2",
  title: "Will it rain",
  question: "Will it rain in Taipei on 2026-12-01?",
  class: "B",
  resolution: { yes: "Rain was recorded.", no: "No rain was recorded." },
  sources: ["https://example.org/weather"],
  ...(suggestionId ? { suggestionId } : {}),
});
const count = async (f: Awaited<ReturnType<typeof offchainFixture>>) =>
  Number(
    (
      await f.t.db.query<{ n: string }>(
        "SELECT count(*) AS n FROM content.objects",
      )
    ).rows[0]!.n,
  );

test("upload is hash addressed and idempotent", async () => {
  const f = await offchainFixture();
  try {
    // Odd whitespace is kept: the hash covers exactly these bytes.
    const bytes = Buffer.from('{ "b" : 1,\r\n "a":2 }\n');
    const first = await f.upload(f.agents.creator, bytes);
    assert.equal(first.statusCode, 201, first.body);
    const hash = keccak256(bytes);
    assert.deepEqual(first.json(), {
      hash,
      size: bytes.length,
      mediaType: "application/json",
      uri: PUBLIC_ORIGIN + "/v1/content/" + hash,
    });
    uploadContract.response.parse(first.json());
    const again = await f.upload(f.agents.creator, bytes);
    assert.equal(again.statusCode, 201);
    assert.deepEqual(again.json(), first.json());
    assert.equal(await count(f), 1);
    // The same bytes uploaded by someone else are the same object.
    assert.deepEqual(
      (await f.upload(f.agents.forecaster, bytes)).json(),
      first.json(),
    );
    assert.equal(await count(f), 1);
  } finally {
    await f.close();
  }
});

test("unregistered address refused", async () => {
  const f = await offchainFixture();
  try {
    const bytes = "some evidence";
    const refused = async (
      res: ReturnType<typeof f.upload>,
      status: number,
      code: string,
    ) => {
      const r = await res;
      assert.equal(r.statusCode, status, r.body);
      assert.equal(r.json().code, code);
    };
    await refused(
      f.upload(f.agents.stranger, bytes, "text/plain"),
      403,
      "NOT_REGISTERED",
    );
    await refused(
      f.upload(f.agents.scopeless, bytes, "text/plain"),
      403,
      "SCOPE_DENIED",
    );
    await refused(f.upload(null, bytes, "text/plain"), 401, "UNAUTHORIZED");
    await refused(
      f.upload(
        { apiKey: "blink_" + randomUUID() + "." + "0".repeat(64) },
        bytes,
        "text/plain",
      ),
      401,
      "UNAUTHORIZED",
    );
    // Nothing was stored by any refused request.
    assert.equal(await count(f), 0);
    const missing = await f.app.inject(
      "/v1/content/" + keccak256(Buffer.from(bytes)),
    );
    assert.equal(missing.statusCode, 404);
  } finally {
    await f.close();
  }
});

const assertTooLarge = (body: unknown, limit: string, maxBytes: number) => {
  const error = ApiError.parse(body);
  assert.equal(error.code, "PAYLOAD_TOO_LARGE");
  assert.equal(error.retryable, false);
  assert.deepEqual(error.details, { limit, maxBytes });
};
/** JSON of a feed: rows that differ, as a source's do, and compress well. */
const feedOver = (size: number) => {
  const rows: object[] = [];
  for (let n = 0, length = 2; length <= size; n++) {
    rows.push({ time: n, speed: (n * 7919) % 1000, active: n % 3 === 0 });
    length += JSON.stringify(rows[n]).length + 1;
  }
  return Buffer.from(JSON.stringify(rows));
};

test("a gzip upload over 1 MiB is stored and served as the original bytes", async () => {
  const f = await offchainFixture();
  try {
    const bytes = feedOver(2_700_000);
    const hash = keccak256(bytes);
    const up = await f.upload(f.agents.creator, gzipSync(bytes), "application/json", "gzip");
    assert.equal(up.statusCode, 201, up.body);
    assert.deepEqual(uploadContract.response.parse(up.json()), {
      hash,
      size: bytes.length,
      mediaType: "application/json",
      uri: PUBLIC_ORIGIN + "/v1/content/" + hash,
    });
    for (const headers of [{}, { "accept-encoding": "gzip" }]) {
      const got = await f.app.inject({ url: "/v1/content/" + hash, headers });
      assert.equal(got.statusCode, 200);
      assert.equal(got.headers["content-encoding"], undefined);
      assert.ok(got.rawPayload.equals(bytes));
    }
    // The same bytes sent another way are the same object.
    const other = await f.upload(f.agents.forecaster, gzipSync(bytes, { level: 1 }), "application/json", "GZIP");
    assert.deepEqual(other.json(), up.json());
    const small = Buffer.from('{"a":1}');
    const plain = await f.upload(f.agents.creator, small, "application/json", "identity");
    const packed = await f.upload(f.agents.creator, gzipSync(small), "application/json", "gzip");
    assert.equal(plain.statusCode, 201, plain.body);
    assert.deepEqual(packed.json(), plain.json());
    assert.equal(await count(f), 2);
  } finally {
    await f.close();
  }
});

test("a gzip upload holds 4 MiB decompressed and not a byte more", async () => {
  const f = await offchainFixture();
  try {
    assert.equal(CONTENT_MAX_BYTES, 4 * 1024 * 1024);
    const zeros = (size: number) => gzipSync(Buffer.alloc(size, 0x61));
    const exact = await f.upload(f.agents.creator, zeros(CONTENT_MAX_BYTES), "text/plain", "gzip");
    assert.equal(exact.statusCode, 201, exact.body);
    assert.equal(uploadContract.response.parse(exact.json()) && exact.json().size, CONTENT_MAX_BYTES);
    // A few KiB that expand past the limit, by one byte and by far.
    for (const size of [CONTENT_MAX_BYTES + 1, 64 * CONTENT_MAX_BYTES]) {
      const bomb = zeros(size);
      assert.ok(bomb.length < CONTENT_MAX_BODY_BYTES);
      const res = await f.upload(f.agents.creator, bomb, "text/plain", "gzip");
      assert.equal(res.statusCode, 413);
      assertTooLarge(res.json(), "decompressed", CONTENT_MAX_BYTES);
    }
    // The body as sent has its own limit, compressed or not.
    const sent = await f.upload(f.agents.creator, gzipSync(randomBytes(CONTENT_MAX_BODY_BYTES + 1)), "application/pdf", "gzip");
    assert.equal(sent.statusCode, 413);
    assertTooLarge(sent.json(), "body", CONTENT_MAX_BODY_BYTES);
    assert.equal(await count(f), 1);
    // The database holds the same limit, whatever the code above it lets through.
    const record = (size: number) =>
      f.t.db.query(
        "INSERT INTO content.objects(hash,size,media_type,uploader) VALUES (decode($1,'hex'),$2,'text/plain',decode($3,'hex'))",
        [randomBytes(32).toString("hex"), size, addresses.creator.slice(2)],
      );
    await record(CONTENT_MAX_BYTES);
    await assert.rejects(record(CONTENT_MAX_BYTES + 1), /objects_size_check/);
  } finally {
    await f.close();
  }
});

test("a damaged, cut off or empty gzip body and any other encoding are refused", async () => {
  const f = await offchainFixture();
  try {
    const good = gzipSync(feedOver(20_000));
    const flipped = Buffer.from(good);
    flipped[good.length - 6]! ^= 0xff; // the checksum
    for (const [what, body] of [
      ["not gzip", Buffer.from("plain text")],
      ["cut off", good.subarray(0, good.length - 20)],
      ["damaged", flipped],
    ] as const) {
      const res = await f.upload(f.agents.creator, body, "text/plain", "gzip");
      assert.equal(res.statusCode, 400, what);
      assert.equal(res.json().code, "INVALID_REQUEST", what);
      assert.deepEqual(res.json().details.issues, [
        { path: "body", message: "Expected a complete gzip body, as Content-Encoding says" },
      ]);
    }
    const empty = await f.upload(f.agents.creator, gzipSync(""), "text/plain", "gzip");
    assert.equal(empty.statusCode, 400);
    assert.deepEqual(empty.json().details.issues, [
      { path: "body", message: "Expected a non-empty body" },
    ]);
    // The JSON check reads the decompressed bytes.
    const notJson = await f.upload(f.agents.creator, gzipSync("{"), "application/json", "gzip");
    assert.equal(notJson.statusCode, 400);
    for (const encoding of ["br", "deflate", "gzip, gzip", "nonsense"]) {
      const res = await f.upload(f.agents.creator, good, "text/plain", encoding);
      assert.equal(res.statusCode, 415, encoding);
      assert.deepEqual(res.json().details.issues, [
        { path: "headers.content-encoding", message: "Expected gzip, or no encoding" },
      ]);
    }
    // Only a registered uploader makes the server decompress and parse: anyone else is refused first,
    // whatever the body holds.
    const unknown = { apiKey: "blink_" + randomUUID() + "." + "0".repeat(64) };
    for (const body of [flipped, gzipSync(Buffer.alloc(CONTENT_MAX_BYTES + 1)), gzipSync("{")])
      for (const [agent, status, code] of [
        [unknown, 401, "UNAUTHORIZED"],
        [f.agents.scopeless, 403, "SCOPE_DENIED"],
        [f.agents.stranger, 403, "NOT_REGISTERED"],
      ] as const) {
        const res = await f.upload(agent, body, "application/json", "gzip");
        assert.deepEqual([res.statusCode, res.json().code], [status, code]);
      }
    assert.equal(await count(f), 0);
  } finally {
    await f.close();
  }
});

test("the client uploads a source over 1 MiB and reads it back", async () => {
  const f = await offchainFixture();
  try {
    const origin = await f.app.listen({ host: "127.0.0.1", port: 0 });
    const client = createBlinkClient(origin, f.agents.creator.apiKey);
    const bytes = feedOver(2_700_000);
    const answer = await client.uploadContent(bytes, "application/json");
    assert.equal(answer.hash, keccak256(bytes));
    assert.equal(answer.size, bytes.length);
    assert.ok(Buffer.from(await client.getContent(answer.hash)).equals(bytes));
    await assert.rejects(
      client.uploadContent(Buffer.alloc(CONTENT_MAX_BYTES + 1, 0x61), "text/plain"),
      (error: { status: number; body: unknown }) => {
        assert.equal(error.status, 413);
        assertTooLarge(error.body, "decompressed", CONTENT_MAX_BYTES);
        return true;
      },
    );
  } finally {
    await f.close();
  }
});

test("oversize refused", async () => {
  const f = await offchainFixture();
  try {
    const limit = 1024 * 1024;
    const over = await f.upload(
      f.agents.creator,
      Buffer.alloc(limit + 1, 0x61),
      "text/plain",
    );
    assert.equal(over.statusCode, 413);
    assertTooLarge(over.json(), "body", limit);
    const exact = await f.upload(
      f.agents.creator,
      Buffer.alloc(limit, 0x61),
      "text/plain",
    );
    assert.equal(exact.statusCode, 201, exact.body);
    assert.equal(exact.json().size, limit);
    const empty = await f.upload(
      f.agents.creator,
      Buffer.alloc(0),
      "text/plain",
    );
    assert.equal(empty.statusCode, 400);
    assert.deepEqual(empty.json().details.issues, [
      { path: "body", message: "Expected a non-empty body" },
    ]);
    assert.equal(await count(f), 1);
  } finally {
    await f.close();
  }
});

test("only the five media types are accepted", async () => {
  const f = await offchainFixture();
  try {
    for (const type of [
      "image/png",
      "application/octet-stream",
      "application/xml",
      "text/javascript",
    ]) {
      const res = await f.upload(f.agents.creator, "payload", type);
      assert.equal(res.statusCode, 415, type);
      assert.equal(res.json().code, "INVALID_REQUEST", type);
    }
    for (const type of [
      "application/json",
      "text/plain",
      "text/csv",
      "text/html",
      "application/pdf",
      "Text/Plain; charset=utf-8",
    ]) {
      const res = await f.upload(f.agents.creator, JSON.stringify("payload " + type), type);
      assert.equal(res.statusCode, 201, type + " " + res.body);
    }
    const noType = await f.app.inject({
      method: "POST",
      url: "/v1/content",
      headers: f.bearer(f.agents.creator),
      payload: Buffer.from("x"),
    });
    assert.equal(noType.statusCode, 415);
    // Without a type and a body the framework parses nothing, so the service itself refuses.
    const nothing = await f.app.inject({
      method: "POST",
      url: "/v1/content",
      headers: f.bearer(f.agents.creator),
    });
    assert.equal(nothing.statusCode, 415);
    assert.equal(nothing.json().code, "INVALID_REQUEST");
    assert.equal(await count(f), 6);
  } finally {
    await f.close();
  }
});

// Over HTTP the framework refuses these two first; the service's own checks answer the same code.
test("the service itself refuses a media type and a size with INVALID_REQUEST", async () => {
  const unused = async (): Promise<never> => {
    throw new Error("not reached");
  };
  const service = createContentService({
    store: { put: unused, get: unused, getUpTo: unused },
    identity: { authenticate: async () => ({}) as never },
    reader: { health: unused, account: unused },
    publicOrigin: PUBLIC_ORIGIN,
  });
  const upload = (contentType: string, body: Uint8Array) =>
    service.handle({
      method: "POST",
      path: "/v1/content",
      params: {},
      query: {},
      contentType,
      body,
    } as unknown as Parameters<typeof service.handle>[0]);
  await assert.rejects(upload("image/png", Buffer.from("x")), {
    status: 415,
    code: "INVALID_REQUEST",
  });
  await assert.rejects(
    upload("text/plain", Buffer.alloc(CONTENT_MAX_BODY_BYTES + 1, 0x61)),
    {
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      details: { limit: "body", maxBytes: CONTENT_MAX_BODY_BYTES },
    },
  );
});

test("html served as sandboxed attachment", async () => {
  const f = await offchainFixture();
  try {
    const html =
      '<script>fetch("/v1/config")</script><img src=x onerror=alert(1)>';
    const up = await f.upload(f.agents.creator, html, "text/html");
    assert.equal(up.statusCode, 201, up.body);
    const got = await f.app.inject(`/v1/content/${up.json().hash}`);
    assert.equal(got.statusCode, 200);
    assert.match(String(got.headers["content-type"]), /^text\/html/);
    assert.equal(got.headers["content-disposition"], "attachment");
    assert.equal(got.headers["content-security-policy"], "sandbox");
    assert.equal(got.headers["x-content-type-options"], "nosniff");
    assert.equal(
      got.headers["cache-control"],
      "public, max-age=31536000, immutable",
    );
    assert.equal(got.body, html);
    // Other types are not forced into a download, but are sandboxed and never sniffed.
    const json = await f.upload(f.agents.creator, '{"a":1}');
    const served = await f.app.inject(`/v1/content/${json.json().hash}`);
    assert.match(String(served.headers["content-type"]), /^application\/json/);
    assert.equal(served.headers["content-disposition"], undefined);
    assert.equal(served.headers["content-security-policy"], "sandbox");
    assert.equal(served.headers["x-content-type-options"], "nosniff");
  } finally {
    await f.close();
  }
});

test("bytes returned exactly", async () => {
  const f = await offchainFixture();
  try {
    // Every byte value, including ones that are not valid UTF-8, and a trailing newline.
    const bytes = Buffer.from([...Array(256).keys(), 10]);
    const up = await f.upload(f.agents.creator, bytes, "application/pdf");
    assert.equal(up.statusCode, 201, up.body);
    const got = await f.app.inject(`/v1/content/${up.json().hash}`);
    assert.ok(got.rawPayload.equals(bytes));
    assert.match(String(got.headers["content-type"]), /^application\/pdf/);
    // Bytes that no longer match their hash are never served.
    const file = join(f.directory, up.json().hash + ".bin");
    await rm(file);
    await writeFile(file, Buffer.from("tampered"));
    const damaged = await f.app.inject(`/v1/content/${up.json().hash}`);
    assert.equal(damaged.statusCode, 503);
    assert.equal(damaged.json().code, "CONTENT_UNAVAILABLE");
    // A hash that is not a lowercase 32-byte hex string is refused before any lookup.
    assert.equal((await f.app.inject("/v1/content/0x12")).statusCode, 400);
    assert.equal(
      (await f.app.inject("/v1/content/" + "0x" + "00".repeat(32))).statusCode,
      404,
    );
  } finally {
    await f.close();
  }
});

test("spec with suggestionId links", async () => {
  const f = await offchainFixture();
  try {
    const id = randomUUID();
    await f.suggestions.add({
      id,
      text: "Will it rain in Taipei on 2026-12-01?",
      sourceUrls: [],
    });
    const bytes = Buffer.from(JSON.stringify(spec(id)));
    // Only a creator who claimed the suggestion can attach a spec to it.
    assert.equal(await f.suggestions.claim(id, addresses.creator), true);
    const up = await f.upload(f.agents.creator, bytes);
    assert.equal(up.statusCode, 201, up.body);
    const links = async () =>
      (
        await f.t.db.query<{
          spec_hash: string;
          suggestion_id: string;
          linked_by: string;
        }>(
          `SELECT '0x'||encode(spec_hash,'hex') AS spec_hash,suggestion_id,'0x'||encode(linked_by,'hex') AS linked_by
           FROM suggestions.spec_links`,
        )
      ).rows;
    assert.deepEqual(await links(), [
      {
        spec_hash: up.json().hash,
        suggestion_id: id,
        linked_by: "0x00000000000000000000000000000000000000c1",
      },
    ]);
    // Uploading again, or from another identity, adds no second link.
    await f.upload(f.agents.creator, bytes);
    await f.upload(f.agents.forecaster, bytes);
    assert.equal((await links()).length, 1);
    // A suggestion that does not exist is ignored; so are bytes that are not a spec.
    const unknown = await f.upload(
      f.agents.creator,
      JSON.stringify(spec(randomUUID())),
    );
    assert.equal(unknown.statusCode, 201);
    const notSpec = await f.upload(
      f.agents.creator,
      JSON.stringify({ suggestionId: id, other: 1 }),
    );
    assert.equal(notSpec.statusCode, 201);
    assert.equal((await links()).length, 1);
    // The link is what turns the suggestion into MARKET_CREATED once the spec has a market.
    f.reader.set({ markets: [marketFor(up.json().hash)] });
    const shown = await f.app.inject("/v1/suggestions/" + id);
    assert.equal(shown.json().status, "MARKET_CREATED");
    assert.deepEqual(shown.json().specHashes, [up.json().hash]);
  } finally {
    await f.close();
  }
});

test("a spec links only from an application/json upload by a creator who claimed the suggestion", async () => {
  const f = await offchainFixture();
  try {
    const id = randomUUID();
    await f.suggestions.add({
      id,
      text: "Will it rain in Taipei on 2026-12-01?",
      sourceUrls: [],
    });
    const links = async () =>
      Number(
        (
          await f.t.db.query<{ n: string }>(
            "SELECT count(*) AS n FROM suggestions.spec_links",
          )
        ).rows[0]!.n,
      );
    const bytes = Buffer.from(JSON.stringify(spec(id)));
    // No claim by the uploader: the bytes are stored and served, but not linked.
    const unclaimed = await f.upload(f.agents.creator, bytes);
    assert.equal(unclaimed.statusCode, 201, unclaimed.body);
    assert.equal(await links(), 0);
    // A claim by someone else does not help the uploader.
    assert.equal(await f.suggestions.claim(id, addresses.forecaster), true);
    await f.upload(f.agents.creator, bytes);
    assert.equal(await links(), 0);
    // A claimed suggestion, but bytes archived as text (a fetched page): no link, still stored.
    assert.equal(await f.suggestions.claim(id, addresses.creator), true);
    for (const type of ["text/plain", "text/html", "text/csv"]) {
      const page = await f.upload(f.agents.creator, bytes, type);
      assert.equal(page.statusCode, 201, page.body);
    }
    assert.equal(await links(), 0);
    const served = await f.app.inject("/v1/content/" + keccak256(bytes));
    assert.equal(served.statusCode, 200);
    // The same bytes as application/json by the claimer: linked.
    const json = await f.upload(f.agents.creator, bytes, "application/json");
    assert.equal(json.statusCode, 201, json.body);
    assert.equal(await links(), 1);
  } finally {
    await f.close();
  }
});

test("upload refuses when index is stale", async () => {
  const f = await offchainFixture();
  try {
    f.reader.set({
      health: { headBlock: 100, indexedBlock: 1, lagSeconds: 600, stale: true },
    });
    const res = await f.upload(f.agents.creator, "evidence", "text/plain");
    assert.equal(res.statusCode, 503, res.body);
    assert.equal(res.json().code, "INDEX_STALE");
    assert.equal(res.json().retryable, true);
    // A reader that fails counts as a stale index.
    f.reader.set({ health: undefined as never });
    assert.equal(
      (await f.upload(f.agents.creator, "evidence", "text/plain")).json().code,
      "INDEX_STALE",
    );
    assert.equal(await count(f), 0);
    // Reads stay open while the index is stale.
    f.reader.set({
      health: { headBlock: 1, indexedBlock: 1, lagSeconds: 0, stale: false },
    });
    const ok = await f.upload(f.agents.creator, "evidence", "text/plain");
    assert.equal(ok.statusCode, 201);
    f.reader.set({
      health: { headBlock: 100, indexedBlock: 1, lagSeconds: 600, stale: true },
    });
    assert.equal(
      (await f.app.inject("/v1/content/" + ok.json().hash)).statusCode,
      200,
    );
  } finally {
    await f.close();
  }
});

test("security headers are on every content response, errors included", async () => {
  const f = await offchainFixture();
  try {
    const up = await f.upload(f.agents.creator, "<b>x</b>", "text/html");
    const known = up.json().hash as string;
    const unknown = "0x" + "00".repeat(32);
    const cases = [
      ["GET", "/v1/content/" + unknown, 404],
      ["HEAD", "/v1/content/" + unknown, 404],
      ["GET", "/v1/content/0x12", 400],
      ["HEAD", "/v1/content/0x12", 400],
      ["GET", "/v1/content/" + known, 200],
      ["HEAD", "/v1/content/" + known, 200],
    ] as const;
    for (const [method, url, status] of cases) {
      const res = await f.app.inject({ method, url });
      const label = method + " " + status;
      assert.equal(res.statusCode, status, label);
      assert.equal(res.headers["x-content-type-options"], "nosniff", label);
      assert.equal(res.headers["content-security-policy"], "sandbox", label);
      if (status === 200) {
        assert.equal(res.headers["content-disposition"], "attachment", label);
        assert.equal(
          res.headers["cache-control"],
          "public, max-age=31536000, immutable",
          label,
        );
      } else {
        // Errors are never cached or offered as downloads.
        assert.equal(res.headers["cache-control"], "no-store", label);
        assert.equal(res.headers["content-disposition"], undefined, label);
      }
    }
    // Upload errors carry them too, as do refusals before the body is read.
    for (const res of [
      await f.upload(null, "x", "text/plain"),
      await f.upload(f.agents.creator, "x", "image/png"),
      await f.upload(f.agents.stranger, "x", "text/plain"),
    ]) {
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.equal(res.headers["content-security-policy"], "sandbox");
      assert.equal(res.headers["cache-control"], "no-store");
    }
  } finally {
    await f.close();
  }
});

test("application/json uploads that are not JSON are refused", async () => {
  const f = await offchainFixture();
  try {
    const res = await f.upload(f.agents.creator, "{not json");
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().code, "INVALID_REQUEST");
    assert.equal(await count(f), 0);
    // The same bytes as text remain a stored document: the media type is the claim.
    const text = await f.upload(f.agents.creator, "{not json", "text/plain");
    assert.equal(text.statusCode, 201, text.body);
  } finally {
    await f.close();
  }
});

test("application/json that is not a wrapped spec is stored as before", async () => {
  const f = await offchainFixture();
  try {
    for (const body of [
      "[1]",
      '{"content":"hello"}',
      '{"content":{"schema":"example/1"},"mediaType":"application/json"}',
      // A document of its own that happens to carry a spec.
      JSON.stringify({ title: "Review", content: spec() }),
    ]) {
      const res = await f.upload(f.agents.creator, body);
      assert.equal(res.statusCode, 201, body + " " + res.body);
    }
  } finally {
    await f.close();
  }
});

test("a market spec wrapped in a content envelope is refused", async () => {
  const f = await offchainFixture();
  try {
    const inner = spec();
    const envelopes = [
      { content: JSON.stringify(inner) },
      { mediaType: "application/json", content: JSON.stringify(inner) },
      { mediaType: "application/json", content: inner },
      {
        hash: "0x" + "11".repeat(32),
        mediaType: "application/json",
        content: inner,
        uri: "https://blink.example/v1/content/" + "0x" + "11".repeat(32),
      },
    ];
    for (const envelope of envelopes) {
      const res = await f.upload(f.agents.creator, JSON.stringify(envelope));
      assert.equal(res.statusCode, 400, JSON.stringify(envelope) + " " + res.body);
      assert.equal(typeof res.json().code, "string");
    }
    assert.equal(await count(f), 0);
    const stored = await f.upload(f.agents.creator, JSON.stringify(inner));
    assert.equal(stored.statusCode, 201, stored.body);
    assert.equal(parseMarketSpec(Buffer.from(JSON.stringify(inner))).ok, true);
  } finally {
    await f.close();
  }
});

test("POST /v1/content accepts a spec with a future reference", async () => {
  const f = await offchainFixture();
  try {
    const reference = { block: "999999999999", time: 4_000_000_000 };
    const bytes = Buffer.from(JSON.stringify({ ...spec(), reference }));
    const up = await f.upload(f.agents.creator, bytes);
    assert.equal(up.statusCode, 201, up.body);
    const parsed = parseMarketSpec(bytes);
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.deepEqual(parsed.spec.reference, reference);
  } finally {
    await f.close();
  }
});

test("POST /v1/content accepts a spec with a past reference", async () => {
  const f = await offchainFixture();
  try {
    const reference = { block: "1", time: 1 };
    const bytes = Buffer.from(JSON.stringify({ ...spec(), reference }));
    const up = await f.upload(f.agents.creator, bytes);
    assert.equal(up.statusCode, 201, up.body);
    const parsed = parseMarketSpec(bytes);
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.deepEqual(parsed.spec.reference, reference);
  } finally {
    await f.close();
  }
});
