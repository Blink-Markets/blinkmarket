import { test } from "node:test";
import assert from "node:assert/strict";
import { renderSketch, SKETCHES } from "../apps/web/lib/docs/sketches.ts";

const viewBoxes = {
  payout: "0 0 1200 600",
  lifecycle: "0 0 1200 660",
  "roles-stages": "0 0 1200 760",
  architecture: "0 0 1200 670",
  "trade-flow": "0 0 1200 620",
  "forecaster-steps": "0 0 1200 760",
  "dispute-rounds": "0 0 1200 660",
  "trader-steps": "0 0 1200 760",
  "maker-steps": "0 0 1200 760",
  "creator-steps": "0 0 1200 760",
  "proposer-steps": "0 0 1200 760",
  "keeper-steps": "0 0 1200 760",
  "onboarding-flow": "0 0 1200 700",
  "errors-retry": "0 0 1200 680",
  "client-quote-check": "0 0 1200 700",
  "trust-settlement": "0 0 1200 760",
  "contracts-map": "0 0 1200 800",
  "agents-model": "0 0 1200 800",
} as const;

test("sketches are deterministic complete svg documents", () => {
  assert.deepEqual([...SKETCHES], [
    "payout", "lifecycle", "roles-stages", "architecture", "trade-flow",
    "forecaster-steps", "dispute-rounds", "trader-steps", "maker-steps", "creator-steps", "proposer-steps", "keeper-steps",
    "onboarding-flow", "errors-retry", "client-quote-check", "trust-settlement", "contracts-map", "agents-model",
  ]);
  for (const name of SKETCHES) {
    const svg = renderSketch(name);
    assert.equal(svg, renderSketch(name), name);
    assert.ok(svg.startsWith("<svg "), name);
    assert.ok(svg.endsWith("</svg>"), name);
    assert.ok(svg.includes('xmlns="http://www.w3.org/2000/svg"'), name);
    assert.ok(svg.includes(`viewBox="${viewBoxes[name]}"`), name);
    assert.match(svg, /<title>[^<]+<\/title>/);
    assert.ok(svg.includes('fill="#ffffff"'), name);
    assert.ok(!/NaN|undefined|Infinity/.test(svg), name);
    assert.ok(!/\d\.\d{2,}/.test(svg.replace(/stroke-width="[^"]*"|opacity="[^"]*"/g, "")), `${name}: unrounded number`);
  }
});

test("sketch text is escaped", () => {
  const svg = renderSketch("payout");
  assert.ok(svg.includes("holds 100 bUSD"));
  assert.ok(!/<text[^>]*>[^<]*[<>][^<]*<\/text>/.test(svg));
});
