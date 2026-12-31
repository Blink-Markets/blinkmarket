// The INVALID result of issue #65 in the projection: the current generation folds three choices,
// refunds an INVALID market at cost and routes its fees by D7 and D8, while a p2-alpha-1
// deployment keeps two choices, half payout and its own fee routing.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProtocolEvent } from "../packages/domain/src/protocol-reducer.ts";
import { presets } from "../packages/schemas/src/index.ts";
import { resolutionRulesOf } from "../packages/adapters/src/protocol-abi-generations.ts";
import { foldProtocolEvents } from "./helpers/fold-steps.ts";
import { UNIT_6, UNIT_18 } from "./helpers/units.ts";

const a = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const h = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const current = presets.baseSepolia;
const p2 = { ...presets.baseSepolia, resolutionRules: "p2-alpha-1" as const };

let index = 0;
const event = (
  name: string,
  args: ProtocolEvent["args"],
  contract: ProtocolEvent["contract"] = "MARKETS",
): ProtocolEvent => ({
  contract,
  emitter: a(99),
  name,
  args,
  blockNumber: 1n,
  blockHash: h(1),
  blockTimestamp: 1000n,
  txHash: h(2),
  txIndex: 0,
  logIndex: index++,
});
const res = (name: string, args: ProtocolEvent["args"]) => event(name, args, "RESOLUTION");

// `unit` is the base units of one whole collateral token: the fill below is 10 shares at 6000 bps.
const lead = (unit: bigint = UNIT_6) => [
  event("MarketCreated", {
    marketId: "1", creator: a(1), specHash: h(3), specURI: "ipfs://spec", templateId: h(4), cls: "0",
    replay: true, openAt: "1000", closeAt: "2000", proposalDeadline: "3000", hardDeadline: "4000",
    maxPairs: "100", creationBond: "1000000",
  }),
  event("MarketOpened", { marketId: "1", openAt: "1001", closeAt: "2000", proposalDeadline: "3000", hardDeadline: "4000" }),
  event("Staked", { juror: a(7), amount: "1000" }, "JURORS"),
  event("MakerDeposited", { maker: a(2), amount: String(10n * unit) }),
  // Pool 1001: creator 250, resolution 150 (tip 7), jurors 150, bounty 150, treasury 301.
  event("QuoteFilled", {
    marketId: "1", digest: h(5), maker: a(2), taker: a(4), side: "0", quantity: "10", priceBps: "6000",
    takerCost: String(6n * unit), makerCost: String(4n * unit), fee: "1001",
  }),
];
const proposed = (outcome: string) => [
  res("Proposed", { id: "1", proposer: a(5), outcome, bond: "5000000", challengeEnd: "2160", evidenceHash: h(11), evidenceURI: "ipfs://e" }),
  event("MarketProposed", { marketId: "1" }),
];
const disputed = (claim?: string) => [
  res("DisputeOpened", {
    disputeId: "1", marketId: "1", challenger: a(6), kind: "1", bond: "5000000", ground: "0", evidenceHash: h(12),
    ...(claim === undefined ? {} : { claim }),
  }),
  event("MarketDisputed", { marketId: "1" }),
];
const appealed = (by: number, choice: string) =>
  res("Appealed", { disputeId: "1", round: "1", appealRound: "1", appellant: a(by), bond: "10000000", choice });
const finalized = (outcome: string) => event("MarketFinalized", { marketId: "1", outcome });
const decided = (choice: string) => [res("DisputeFinalized", { disputeId: "1", choice }), finalized(choice)];
const distributed = () => event("FeesDistributed", { marketId: "1", amount: "1001", keeper: a(9), keeperTip: "7" });
const redeemed = (account: number, yes: string, no: string, payout: string) =>
  event("PositionRedeemed", { marketId: "1", account: a(account), yes, no, payout });
const shares = (p: ReturnType<typeof foldProtocolEvents>) => {
  const { treasury, creator, resolution, jurors, bounty, bountyWinner } = p.fees.get("1")!;
  return { treasury, creator, resolution, jurors, bounty, bountyWinner };
};

test("a revealed and settled INVALID vote folds into a third weight", () => {
  const p = foldProtocolEvents(
    [
      ...lead(), ...proposed("0"), ...disputed("1"),
      res("VoteCommitted", { disputeId: "1", round: "0", juror: a(7), weight: "100" }),
      res("VoteRevealed", { disputeId: "1", round: "0", juror: a(7), choice: "2" }),
      res("RoundSettled", { disputeId: "1", round: "0", choice: "2", appealEnd: "2500" }),
      ...decided("2"),
    ],
    current, UNIT_6,
  );
  const round = p.rounds.get("1:0")!;
  assert.deepEqual(round.revealedWeight, ["0", "0", "100"]);
  assert.equal(round.leadingChoice, 2);
  assert.equal(p.disputes.get("1")!.finalChoice, 2);
});

test("an overturning INVALID pays the overturn share to the first bond that backed it", () => {
  const p = foldProtocolEvents(
    [...lead(), ...proposed("0"), ...disputed("1"), appealed(8, "2"), ...decided("2"), distributed()],
    current, UNIT_6,
  );
  // Creator and resolution shares go to the treasury: 301 + 250 + 143.
  assert.deepEqual(shares(p), { treasury: "694", creator: "0", resolution: "0", jurors: "150", bounty: "150", bountyWinner: a(8) });
});

test("an INVALID proposal that stood pays its proposer", () => {
  const p = foldProtocolEvents([...lead(), ...proposed("2"), finalized("2"), distributed()], current, UNIT_6);
  assert.deepEqual(shares(p), { treasury: "701", creator: "0", resolution: "143", jurors: "150", bounty: "0", bountyWinner: null });
});

test("an undecided INVALID pays nobody for a result, even when the proposal said INVALID", () => {
  const p = foldProtocolEvents(
    [
      ...lead(), ...proposed("2"), ...disputed("0"),
      res("TimeoutFinalized", { id: "1", returnedBond: "10000000", forfeitedBonds: "0" }),
      finalized("2"), distributed(),
    ],
    current, UNIT_6,
  );
  assert.deepEqual(shares(p), { treasury: "844", creator: "0", resolution: "0", jurors: "150", bounty: "0", bountyWinner: null });
});

test("an overturn goes to the first backer of the final answer, not to a challenger who claimed another", () => {
  const p = foldProtocolEvents(
    [...lead(), ...proposed("0"), ...disputed("2"), appealed(8, "1"), ...decided("1"), distributed()],
    current, UNIT_6,
  );
  assert.deepEqual(shares(p), { treasury: "301", creator: "250", resolution: "0", jurors: "293", bounty: "150", bountyWinner: a(8) });
});

for (const [label, unit] of [
  ["6 decimals", UNIT_6],
  ["18 decimals", UNIT_18],
] as const)
  test(`an INVALID market refunds each position at its cost, with ${label}`, () => {
    const events = [...lead(unit), ...proposed("2"), finalized("2")];
    const open = foldProtocolEvents(events, current, unit);
    assert.equal(open.positions.get(`1:${a(4)}`)!.costMicros, String(6n * unit));
    assert.equal(open.positions.get(`1:${a(2)}`)!.costMicros, String(4n * unit));
    const p = foldProtocolEvents(
      [...events, redeemed(4, "10", "0", String(6n * unit)), redeemed(2, "0", "10", String(4n * unit))],
      current,
      unit,
    );
    assert.equal(p.markets.get("1")!.escrowMicros, "0");
    assert.equal(p.positions.get(`1:${a(4)}`)!.costMicros, "0");
    assert.throws(
      () => foldProtocolEvents([...events, redeemed(4, "10", "0", String(5n * unit))], current, unit),
      /payout mismatch/,
    );
  });

test("p2-alpha-1 keeps two choices, half payout and its fee routing", () => {
  const timeout = [
    ...lead(), ...proposed("0"), ...disputed(),
    res("TimeoutFinalized", { id: "1", returnedBond: "10000000", forfeitedBonds: "0" }),
    finalized("2"), distributed(), redeemed(4, "10", "0", "5000000"),
  ];
  const p = foldProtocolEvents(timeout, p2, UNIT_6);
  assert.equal(p.positions.get(`1:${a(4)}`)!.costMicros, undefined);
  assert.deepEqual(shares(p), { treasury: "301", creator: "0", resolution: "0", jurors: "693", bounty: "0", bountyWinner: null });
  const open = [...lead(), ...proposed("0"), ...disputed()];
  assert.deepEqual(foldProtocolEvents(open, p2, UNIT_6).rounds.get("1:0")!.revealedWeight, ["0", "0"]);
  assert.throws(
    () => foldProtocolEvents([...open, res("RoundSettled", { disputeId: "1", round: "0", choice: "2", appealEnd: "2500" })], p2, UNIT_6),
    /invalid choice/,
  );
});

test("the rule set follows the manifest abiHash of the resolution contract", () => {
  const record = (abiHash: string) => ({ contracts: { BlinkResolution: { abiHash } } }) as never;
  assert.equal(resolutionRulesOf(record("0xababaf21042111812347a572e80b79f8ce8cce01f4905bc93291457382f57f7e")), "p2-alpha-1");
  assert.equal(resolutionRulesOf(record(h(1))), "current");
});
