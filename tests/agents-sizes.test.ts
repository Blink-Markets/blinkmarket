import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ProtocolParams, presets } from "../packages/schemas/src/index.ts";
import {
  jurorMinClaimDefaultOf,
  makerBalanceUnitsOf,
  traderQuantityOf,
} from "../examples/agents/src/lib/sizes.ts";
import { workingBalanceOf } from "../examples/agents/src/roles/maker.ts";

const WAD = 10n ** 18n;
const p2Alpha1 = ProtocolParams.parse(
  JSON.parse(readFileSync("deployments/base-sepolia/p2-alpha-1.manifest.json", "utf8")).params,
);
const shares = (n: bigint, hundredths = 0n) => n * WAD + (hundredths * WAD) / 100n;

test("on p2-alpha-1 the sizes stay at 10 outcome shares, 100 units of maker balance and a claim of 1 unit", () => {
  assert.equal(traderQuantityOf(p2Alpha1), 10n);
  assert.equal(makerBalanceUnitsOf(p2Alpha1), 100n);
  assert.equal(jurorMinClaimDefaultOf(p2Alpha1), 1_000_000n);
  const deployment = { shared: { busd: "0x" + "dd".repeat(20) }, params: p2Alpha1 };
  assert.equal(workingBalanceOf(deployment as never), 100_000_000n);
});

test("the sizes follow the parameters of the testnet presets", () => {
  for (const [name, preset] of Object.entries(presets)) {
    assert.equal(traderQuantityOf(preset), 1n, name + " trader quantity");
    assert.equal(makerBalanceUnitsOf(preset), 10n, name + " maker balance");
    assert.equal(jurorMinClaimDefaultOf(preset), shares(0n, 5n), name + " juror claim is 0.05 share");
  }
});

test("the agents' README states the juror stake that an open pair needs at the preset parameters", () => {
  const readme = readFileSync("examples/agents/README.md", "utf8");
  for (const [name, p] of Object.entries(presets)) {
    // BlinkJurors.attackCostMicros over the security multiple, as createMarket bounds the open payouts.
    const pairs = (stake: bigint) =>
      (((stake * WAD * BigInt(p.quorumBps[0])) / 20_000n) * 10_000n) / BigInt(p.securityMultipleBps) / WAD;
    assert.deepEqual([10n, 19n, 20n, 30n, 500n, 10_000n].map(pairs), [0n, 0n, 1n, 1n, 25n, 500n], name);
    assert.equal(p.maxMarketPairs, 500, name);
  }
  assert.match(readme, /each open pair needs 20 staked shares\*\*/);
  for (const row of [/^\| 10 shares .*\| 0: /m, /^\| 20 shares .*\| 1 \|$/m, /^\| 30 shares .*\| 1 \|$/m, /^\| 500 shares \| 25,/m, /^\| 10,000 shares \| 500,/m])
    assert.match(readme, row);
});

test("the trader's quantity is maxFillShares / 10, at least 1 and at most 10", () => {
  for (const [maxFill, expected] of [[5, 1n], [9, 1n], [10, 1n], [20, 2n], [55, 5n], [100, 10n], [1_000, 10n]] as const)
    assert.equal(traderQuantityOf({ maxFillShares: maxFill }), expected, String(maxFill));
  assert.equal(makerBalanceUnitsOf({ maxFillShares: 55 }), 50n);
});

// What each role costs from registration to its first action runs on a chain: tests/anvil/role-costs.test.ts.
test("one fill at any price and the maker fee on it fit the maker's working balance", () => {
  const p = presets.alpha;
  const quantity = traderQuantityOf(p) * WAD;
  // The maker pays makerFeeShareBps of the taker rate on the notional of each fill (#109), out of its working balance.
  const makerFee = (quantity * BigInt(p.feeBps) * BigInt(p.makerFeeShareBps!)) / 100_000_000n;
  assert.ok(makerFee > 0n && makerFee * 10n < quantity, "the maker fee is a small part of one fill");
  assert.ok(quantity + makerFee <= makerBalanceUnitsOf(p) * WAD, "one fill and its maker fee fit the working balance");
});
