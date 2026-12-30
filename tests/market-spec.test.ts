import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { keccak256 } from "viem";
import { MARKET_SPEC_MAX_BYTES, parseMarketSpec } from "../packages/schemas/src/index.ts";

const hash = (c: string) => "0x" + c.repeat(64);
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
const specB = {
  schema: "blink.market-spec/0.2",
  title: "Will the Base Sepolia gas price exceed 1 gwei on 2026-12-01?",
  question: "Does the median gas price of block 1,000,000 exceed 1 gwei?",
  class: "B",
  resolution: { yes: "Median above 1 gwei.", no: "Median at or below 1 gwei." },
  sources: ["https://sepolia.basescan.org/"],
};
const specA = {
  ...specB,
  class: "A",
  computation: {
    templateId: hash("1"),
    parserHash: hash("2"),
    extraction: "Read baseFeePerGas of block 1,000,000.",
  },
};

test("a valid B spec parses", () => {
  const result = parseMarketSpec(encode(specB));
  assert.ok(result.ok);
  assert.equal(result.spec.class, "B");
  assert.equal(result.spec.resolution.invalid, undefined);
});

test("a class A spec needs computation", () => {
  assert.ok(parseMarketSpec(encode(specA)).ok);
  const { computation: _computation, ...withoutComputation } = specA;
  const result = parseMarketSpec(encode(withoutComputation));
  assert.equal(result.ok, false);
});

test("a BOM or invalid UTF-8 fails", () => {
  const bytes = encode(specB);
  const withBom = Uint8Array.from([0xef, 0xbb, 0xbf, ...bytes]);
  const bom = parseMarketSpec(withBom);
  assert.deepEqual(bom, { ok: false, reason: "BOM" });
  const bad = Uint8Array.from([...bytes.slice(0, -2), 0xff, 0xfe, 0x7d]);
  const invalid = parseMarketSpec(bad);
  assert.deepEqual(invalid, { ok: false, reason: "INVALID_UTF8" });
});

test("non-JSON, unknown fields, http sources and long titles fail", () => {
  assert.equal(parseMarketSpec(new TextEncoder().encode("nope")).ok, false);
  assert.equal(parseMarketSpec(encode({ ...specB, extra: 1 })).ok, false);
  assert.equal(
    parseMarketSpec(encode({ ...specB, sources: ["http://example.com/"] })).ok,
    false,
  );
  assert.equal(
    parseMarketSpec(encode({ ...specB, title: "x".repeat(201) })).ok,
    false,
  );
  assert.equal(parseMarketSpec(encode({ ...specB, title: "" })).ok, false);
});

test("a retired v0.1 spec is refused", () => {
  const bytes = new Uint8Array(readFileSync("fixtures/replay/market-spec.json"));
  assert.equal(JSON.parse(new TextDecoder().decode(bytes)).schemaVersion, "blink.market.v0.1");
  const result = parseMarketSpec(bytes);
  assert.ok(!result.ok);
  assert.match(result.reason, /^INVALID_SPEC: schema:/);
});

test("suggestionId round-trips", () => {
  const suggestionId = "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
  const result = parseMarketSpec(encode({ ...specB, suggestionId }));
  assert.ok(result.ok);
  assert.equal(result.spec.suggestionId, suggestionId);
  assert.equal(
    parseMarketSpec(encode({ ...specB, suggestionId: "not-a-uuid" })).ok,
    false,
  );
});

test("a spec with no reference parses", () => {
  const result = parseMarketSpec(encode(specB));
  assert.ok(result.ok);
  assert.equal(result.spec.reference, undefined);
});

test("an empty reference object fails", () => {
  const result = parseMarketSpec(encode({ ...specB, reference: {} }));
  assert.equal(result.ok, false);
  if (!result.ok)
    assert.equal(result.reason, "INVALID_SPEC: reference: at least one of block or time");
});

test("a block-only reference parses", () => {
  for (const block of ["0", "10"]) {
    const result = parseMarketSpec(encode({ ...specB, reference: { block } }));
    assert.ok(result.ok, block);
    if (!result.ok) continue;
    assert.equal(result.spec.reference?.block, block);
    assert.equal(result.spec.reference?.time, undefined);
  }
});

test("a time-only reference parses", () => {
  const result = parseMarketSpec(encode({ ...specB, reference: { time: 1_700_000_000 } }));
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.equal(result.spec.reference?.time, 1_700_000_000);
  assert.equal(result.spec.reference?.block, undefined);
});

test("a reference with both block and time parses", () => {
  const reference = { block: "10", time: 1_700_000_000 };
  const result = parseMarketSpec(encode({ ...specB, reference }));
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.deepEqual(result.spec.reference, reference);
});

test("a reference rejects negative, non-integer, wrong-type and unknown keys", () => {
  const reason = (reference: unknown) => {
    const result = parseMarketSpec(encode({ ...specB, reference }));
    assert.equal(result.ok, false);
    return result.ok ? "" : result.reason;
  };
  const blockPattern = "INVALID_SPEC: reference.block: Invalid string: must match pattern /^(0|[1-9][0-9]*)$/";
  assert.equal(reason({ block: "-1" }), blockPattern);
  assert.equal(reason({ block: "1.5" }), blockPattern);
  assert.equal(reason({ block: "01" }), blockPattern);
  assert.equal(reason({ block: 10 }), "INVALID_SPEC: reference.block: Invalid input: expected string, received number");
  assert.equal(reason({ block: null }), "INVALID_SPEC: reference.block: Invalid input: expected string, received null");
  assert.equal(reason({ time: -1 }), "INVALID_SPEC: reference.time: Too small: expected number to be >0");
  assert.equal(reason({ time: 0 }), "INVALID_SPEC: reference.time: Too small: expected number to be >0");
  assert.equal(reason({ time: 1.5 }), "INVALID_SPEC: reference.time: Invalid input: expected int, received number");
  assert.equal(reason({ time: "10" }), "INVALID_SPEC: reference.time: Invalid input: expected number, received string");
  assert.equal(reason({ block: "10", extra: 1 }), 'INVALID_SPEC: reference: Unrecognized key: "extra"');
  assert.equal(reason(null), "INVALID_SPEC: reference: Invalid input: expected object, received null");
});

test("the parse result keeps the input bytes", () => {
  // Pretty-printed with a trailing newline: re-serializing would change the hash.
  const bytes = new TextEncoder().encode(JSON.stringify(specB, null, 2) + "\n");
  const result = parseMarketSpec(bytes);
  assert.ok(result.ok);
  assert.equal(keccak256(result.bytes), keccak256(bytes));
  assert.equal(result.bytes, bytes);
});

test("a spec may hold MARKET_SPEC_MAX_BYTES bytes and not one more", () => {
  assert.equal(MARKET_SPEC_MAX_BYTES, 8192, "the creator and client guides give this number");
  // Bytes, not characters: each of these characters is 3 bytes in UTF-8.
  const wide = { ...specB, question: "\u6e2c".repeat(2000) };
  const url = "https://example.com/";
  const room = MARKET_SPEC_MAX_BYTES - encode({ ...wide, sources: [url] }).length;
  const at = encode({ ...wide, sources: [url + "a".repeat(room)] });
  assert.equal(at.length, MARKET_SPEC_MAX_BYTES);
  assert.ok(parseMarketSpec(at).ok);
  const over = encode({ ...wide, sources: [url + "a".repeat(room + 1)] });
  assert.deepEqual(parseMarketSpec(over), {
    ok: false,
    reason: `SPEC_TOO_LARGE: ${MARKET_SPEC_MAX_BYTES + 1} bytes, at most ${MARKET_SPEC_MAX_BYTES}`,
  });
});

test("the reason of a refused spec stays short whatever the spec holds", () => {
  // The schema's message for an unknown key repeats the key.
  for (const length of [7000, 600_000]) {
    const result = parseMarketSpec(encode({ ...specB, ["k".repeat(length)]: 1 }));
    assert.ok(!result.ok);
    assert.ok(result.reason.length <= 500, `${length}: ${result.reason.length}`);
  }
});
