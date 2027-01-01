import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  tradable,
  creditAt,
  type ProtocolEvent,
} from "../packages/domain/src/protocol-reducer.ts";
import { presets, type FoldParams } from "../packages/schemas/src/index.ts";
import { foldProtocolEvents } from "./helpers/fold-steps.ts";
import { UNIT_6, UNIT_18 } from "./helpers/units.ts";
const a = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const h = (n: number) => "0x" + n.toString(16).padStart(64, "0");
let index = 0;
export const event = (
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
export const created = () =>
  event("MarketCreated", {
    marketId: "1",
    creator: a(1),
    specHash: h(3),
    specURI: "ipfs://spec",
    templateId: h(4),
    cls: "0",
    replay: true,
    openAt: "1000",
    closeAt: "2000",
    proposalDeadline: "3000",
    hardDeadline: "4000",
    maxPairs: "100",
    creationBond: "1000000",
  });
export const opened = (schedule: Record<string, string> = {}) =>
  event("MarketOpened", {
    marketId: "1",
    openAt: "1001",
    closeAt: "2000",
    proposalDeadline: "3000",
    hardDeadline: "4000",
    ...schedule,
  });
export const fill = (maker = a(2), digest = h(5)) =>
  event("QuoteFilled", {
    marketId: "1",
    digest,
    maker,
    taker: a(4),
    side: "0",
    quantity: "10",
    priceBps: "6000",
    takerCost: "6000000",
    makerCost: "4000000",
    fee: "60000",
  });
test("normal lifecycle projection", () => {
  const p = foldProtocolEvents([
    event("Registered", { account: a(1), feePaid: "1" }, "REGISTRY"),
    event(
      "RoleJoined",
      { account: a(1), role: "0", amount: "100000000" },
      "REGISTRY",
    ),
    event("TemplateRegistered", {
      templateId: h(4),
      cls: "0",
      parserHash: h(6),
      uri: "ipfs://template",
    }),
    created(),
    opened(),
    event("MakerDeposited", { maker: a(2), amount: "10000000" }),
    event("MakerDeposited", { maker: a(3), amount: "10000000" }),
    fill(),
    fill(a(3), h(7)),
    event("MarketProposed", { marketId: "1" }),
    event("MarketFinalized", { marketId: "1", outcome: "0" }),
    // The keeper's reward changes no projection; a p2-alpha-1 journal has none.
    event("KeeperRewarded", { marketId: "1", keeper: a(5), amount: "100000" }),
    event("FeesDistributed", {
      marketId: "1",
      amount: "120000",
      keeper: a(5),
      keeperTip: "900", // 5% of the 15% resolution share, from the default Params
    }),
    event("PositionRedeemed", {
      marketId: "1",
      account: a(4),
      yes: "20",
      no: "0",
      payout: "20000000",
    }),
    event("PositionRedeemed", {
      marketId: "1",
      account: a(2),
      yes: "0",
      no: "10",
      payout: "0",
    }),
    event("PositionRedeemed", {
      marketId: "1",
      account: a(3),
      yes: "0",
      no: "10",
      payout: "0",
    }),
  ], presets.baseSepolia, UNIT_6);
  assert.equal(p.markets.get("1")?.state, "FINAL");
  assert.equal(p.markets.get("1")?.escrowMicros, "0");
  assert.equal(p.markets.get("1")?.feePoolMicros, "0");
  assert.equal(p.makers.get(a(2))?.freeMicros, "6000000");
  assert.equal(p.makers.get(a(3))?.freeMicros, "6000000");
  assert.equal(p.positions.get("1:" + a(4))?.yesShares, "0");
  assert.equal(p.positions.get("1:" + a(4))?.redeemedPayoutMicros, "20000000");
});
test("status of PENDING and CANCELLED markets is not tradable", () => {
  const m = foldProtocolEvents([created()], presets.baseSepolia, UNIT_6).markets.get("1")!;
  for (const state of [
    "PENDING",
    "CANCELLED",
    "PROPOSED",
    "DISPUTED",
    "FINAL",
  ] as const)
    assert.equal(tradable({ ...m, state }, 1001), false);
  assert.equal(tradable({ ...m, state: "OPEN" }, 1999), true);
  assert.equal(tradable({ ...m, state: "OPEN" }, 2000), false);
});
test("a rejected creation challenge shifts the schedule MarketOpened reports", () => {
  const p = foldProtocolEvents([
    created(),
    event("CreationChallenged", { marketId: "1" }),
    opened({
      openAt: "1500",
      closeAt: "2500",
      proposalDeadline: "3500",
      hardDeadline: "4500",
    }),
    event("CreationResolved", {
      marketId: "1",
      upheld: false,
      challenger: a(5),
      bond: "0",
      jurorCut: "0",
    }),
  ], presets.baseSepolia, UNIT_6);
  const m = p.markets.get("1")!;
  assert.equal(m.state, "OPEN");
  assert.equal(m.creationChallenged, false);
  assert.deepEqual(
    [m.openAt, m.closeAt, m.proposalDeadline, m.hardDeadline],
    [1500, 2500, 3500, 4500],
  );
});
test("a rejected creation challenge can cancel a market that has no room to shift", () => {
  const p = foldProtocolEvents([
    created(),
    event("CreationChallenged", { marketId: "1" }),
    event("MarketCancelled", { marketId: "1" }),
    event("CreationResolved", {
      marketId: "1",
      upheld: false,
      challenger: a(5),
      bond: "0",
      jurorCut: "0",
    }),
  ], presets.baseSepolia, UNIT_6);
  const m = p.markets.get("1")!;
  assert.equal(m.state, "CANCELLED");
  assert.equal(m.creationChallenged, false);
  assert.throws(() =>
    foldProtocolEvents([
      created(),
      opened(),
      event("MarketCancelled", { marketId: "1" }),
    ], presets.baseSepolia, UNIT_6),
  );
});
test("digest consumed and cancelled", () => {
  const p = foldProtocolEvents([
    created(),
    opened(),
    event("MakerDeposited", { maker: a(2), amount: "10000000" }),
    fill(),
    event("QuoteCancelled", { digest: h(9) }),
  ], presets.baseSepolia, UNIT_6);
  assert.equal(p.digests.get(h(5)), "CONSUMED");
  assert.equal(p.digests.get(h(9)), "CANCELLED");
});
test("a maker fee leaves the maker's free balance and joins the fee pool", () => {
  const p = foldProtocolEvents([
    created(),
    event("MarketOpened", { marketId: "1", openAt: "1001" }),
    event("MakerDeposited", { maker: a(2), amount: "10000000" }),
    // BlinkMarkets emits the maker fee just before the fill's QuoteFilled.
    event("MakerFeeCharged", { marketId: "1", maker: a(2), fee: "15000" }),
    fill(),
  ], presets.baseSepolia, UNIT_6);
  assert.equal(p.makers.get(a(2))?.freeMicros, (10_000_000n - 15_000n - 4_000_000n).toString());
  assert.equal(p.markets.get("1")?.feePoolMicros, (15_000n + 60_000n).toString());
});
test("a maker fee needs an open market and enough free balance", () => {
  assert.throws(() =>
    foldProtocolEvents([
      created(),
      event("MakerDeposited", { maker: a(2), amount: "10000000" }),
      event("MakerFeeCharged", { marketId: "1", maker: a(2), fee: "1" }),
    ], presets.baseSepolia, UNIT_6),
  );
  assert.throws(() =>
    foldProtocolEvents([
      created(),
      event("MarketOpened", { marketId: "1", openAt: "1001" }),
      event("MakerFeeCharged", { marketId: "1", maker: a(2), fee: "1" }),
    ], presets.baseSepolia, UNIT_6),
  );
});
test("maker epoch is per maker", () => {
  const p = foldProtocolEvents([
    event("MakerEpochIncremented", { maker: a(2), epoch: "1" }),
    event("MakerEpochIncremented", { maker: a(3), epoch: "1" }),
    event("MakerEpochIncremented", { maker: a(2), epoch: "2" }),
  ], presets.baseSepolia, UNIT_6);
  assert.equal(p.makers.get(a(2))?.epoch, "2");
  assert.equal(p.makers.get(a(3))?.epoch, "1");
});
test("credit decay vectors", () => {
  // Values are verified by RegistryTest.test_indexerCreditDecayVectors via real creditOf calls (Foundry).
  for (const [elapsed, expected] of [
    [0, 100],
    [100, 50],
    [250, 25],
    [4000, 0],
  ])
    assert.equal(
      creditAt({ value: 100, updatedAt: 1000 }, 1000 + elapsed!, 100),
      expected,
    );
});
test("credit updates retain partial half-life periods", () => {
  const gain = (at: bigint, credit: string) => ({
    ...event(
      "CreditGained",
      { account: a(1), role: "0", amount: "1", credit },
      "REGISTRY",
    ),
    blockNumber: at,
    blockTimestamp: at,
  });
  const p = foldProtocolEvents([gain(1000n, "100"), gain(1250n, "26")], 100, UNIT_6);
  assert.deepEqual(p.accounts.get(a(1))?.credit.CREATOR, {
    value: 26,
    updatedAt: 1200,
  });
  assert.equal(creditAt(p.accounts.get(a(1))?.credit.CREATOR, 1300, 100), 13);
});
test("every generation ABI event is folded or explicitly retained in the journal", async () => {
  // The current generation's ABIs and the frozen ones of the house contracts.
  const { protocolAbiFor } =
    await import("../packages/adapters/src/protocol-abi-generations.ts");
  const { applyProtocolEvent, emptyProtocolProjection, ChainProjectionError } =
    await import("../packages/domain/src/protocol-reducer.ts");
  for (const contract of [
    "registry",
    "jurors",
    "markets",
    "resolution",
    "faucet",
    "anchor",
    "governor",
  ] as const)
    for (const item of protocolAbiFor({ contracts: {} })[contract]) {
      if (item.type !== "event") continue;
      const e = event(
        item.name,
        { role: "0", account: a(1) },
        contract.toUpperCase() as ProtocolEvent["contract"],
      );
      try {
        applyProtocolEvent(emptyProtocolProjection(), e, presets.baseSepolia, UNIT_6);
      } catch (error) {
        assert.ok(error instanceof ChainProjectionError);
        assert.equal(
          /unknown.*event|unhandled event/.test(error.message),
          false,
          `${contract}.${item.name}`,
        );
      }
    }
});
test("rejected single-event folds never mutate their input", async () => {
  const { applyProtocolEvent } =
    await import("../packages/domain/src/protocol-reducer.ts");
  const p = foldProtocolEvents([created()], presets.baseSepolia, UNIT_6),
    before = structuredClone(p);
  assert.throws(() => applyProtocolEvent(p, fill(), presets.baseSepolia, UNIT_6));
  assert.deepEqual(p, before);
});
test("a refused event takes back the events before it, entries they created included", async () => {
  const { advanceProtocolProjection, ChainProjectionError } =
    await import("../packages/domain/src/protocol-reducer.ts");
  const p = foldProtocolEvents([created()], presets.baseSepolia, UNIT_6),
    before = structuredClone(p);
  let refusal: unknown;
  try {
    // The first event creates a maker and the second takes out more than there is.
    advanceProtocolProjection(p, [
      event("MakerDeposited", { maker: a(5), amount: "1" }),
      event("MakerWithdrawn", { maker: a(5), amount: "2" }),
    ], presets.baseSepolia, UNIT_6);
  } catch (error) {
    refusal = error;
  }
  assert.ok(refusal instanceof ChainProjectionError);
  assert.deepEqual(p, before);
});
test("zero-decayed credit gains preserve the materialised partial period", () => {
  const first = {
    ...event(
      "CreditGained",
      { account: a(1), role: "0", amount: "1", credit: "1" },
      "REGISTRY",
    ),
    blockNumber: 1000n,
    blockTimestamp: 1000n,
  };
  const next = {
    ...event(
      "CreditGained",
      { account: a(1), role: "0", amount: "1", credit: "1" },
      "REGISTRY",
    ),
    blockNumber: 1150n,
    blockTimestamp: 1150n,
  };
  const p = foldProtocolEvents([first, next], 100, UNIT_6);
  assert.deepEqual(p.accounts.get(a(1))?.credit.CREATOR, {
    value: 1,
    updatedAt: 1100,
  });
  assert.equal(creditAt(p.accounts.get(a(1))?.credit.CREATOR, 1200, 100), 0);
});
test("registry stake, obligations, exits and imported credit follow their events", () => {
  const r = (name: string, args: ProtocolEvent["args"]) =>
    event(name, { account: a(1), role: "2", ...args }, "REGISTRY");
  const first = [
    r("Registered", { feePaid: "1" }),
    r("RoleJoined", { amount: "100" }),
    r("RoleStakeAdded", { amount: "5" }),
    r("RoleSlashed", { amount: "10" }),
    r("RoleLocked", { openObligations: "1" }),
    r("CreditGained", { amount: "20", credit: "20" }),
    r("CreditLost", { amount: "6", credit: "14" }),
    r("CreditImported", { amount: "3", credit: "17" }),
  ];
  const active = foldProtocolEvents(first, presets.baseSepolia, UNIT_6).accounts.get(a(1))!;
  assert.equal(active.roles.TAKER.stakeMicros, "95");
  assert.equal(active.roles.TAKER.openObligations, 1);
  assert.deepEqual(active.credit.TAKER, { value: 17, updatedAt: 1000 });
  const exiting = foldProtocolEvents([
    ...first,
    r("RoleExitRequested", { withdrawableAt: "1060" }),
  ], presets.baseSepolia, UNIT_6).accounts.get(a(1))!;
  assert.equal(exiting.roles.TAKER.active, false);
  assert.equal(exiting.roles.TAKER.exitRequestedAt, 1000);
  const withdrawn = foldProtocolEvents([
    ...first,
    r("RoleExitRequested", { withdrawableAt: "1060" }),
    r("RoleUnlocked", { openObligations: "0" }),
    r("RoleWithdrawn", { amount: "95" }),
  ], presets.baseSepolia, UNIT_6).accounts.get(a(1))!;
  assert.deepEqual(withdrawn.roles.TAKER, {
    stakeMicros: "0",
    active: false,
    exitRequestedAt: null,
    openObligations: 0,
  });
});

// ---- Task 7: resolution, juror and fee projections ----
const at = (seconds: number, e: ProtocolEvent): ProtocolEvent => ({
  ...e,
  blockNumber: BigInt(seconds),
  blockTimestamp: BigInt(seconds),
});
const res = (name: string, args: ProtocolEvent["args"]) =>
  event(name, args, "RESOLUTION");
const jur = (name: string, args: ProtocolEvent["args"]) =>
  event(name, args, "JURORS");
const alpha = presets.alpha;
const proposed = (outcome: string, proposer = a(5)) => [
  res("Proposed", {
    id: "1",
    proposer,
    outcome,
    bond: "5000000",
    challengeEnd: "2160",
    evidenceHash: h(11),
    evidenceURI: "ipfs://evidence",
  }),
  event("MarketProposed", { marketId: "1" }),
];
const dispute = (id = "1", kind = "1") => [
  res("DisputeOpened", {
    disputeId: id,
    marketId: "1",
    challenger: a(6),
    kind,
    bond: "5000000",
    ground: "0",
    evidenceHash: h(12), claim: "1",
  }),
  event("MarketDisputed", { marketId: "1" }),
];
const base = () => [
  created(),
  opened(),
];

test("dispute with appeal projection", () => {
  const p = foldProtocolEvents(
    [
      ...base(),
      ...proposed("0").map((e) => at(2100, e)),
      ...dispute().map((e) => at(2110, e)),
      at(2120, res("VoteCommitted", { disputeId: "1", round: "0", juror: a(7), weight: "100" })),
      at(2120, res("VoteCommitted", { disputeId: "1", round: "0", juror: a(8), weight: "50" })),
      at(2150, res("VoteRevealed", { disputeId: "1", round: "0", juror: a(7), choice: "1" })),
      // quorum not met: the round restarts at the same appeal level
      at(2175, res("RoundRestarted", { disputeId: "1", round: "1", appealRound: "0", snapshotAt: "2174" })),
      at(2180, res("VoteCommitted", { disputeId: "1", round: "1", juror: a(7), weight: "100" })),
      at(2180, res("VoteCommitted", { disputeId: "1", round: "1", juror: a(8), weight: "50" })),
      at(2210, res("VoteRevealed", { disputeId: "1", round: "1", juror: a(7), choice: "1" })),
      at(2210, res("VoteRevealed", { disputeId: "1", round: "1", juror: a(8), choice: "1" })),
      at(2240, res("RoundSettled", { disputeId: "1", round: "1", appealRound: "0", choice: "1", appealEnd: "2265" })),
      at(2250, res("Appealed", { disputeId: "1", round: "2", appealRound: "1", appellant: a(5), bond: "10000000", choice: "0" })),
      at(2255, res("VoteCommitted", { disputeId: "1", round: "2", juror: a(7), weight: "100" })),
      at(2285, res("VoteRevealed", { disputeId: "1", round: "2", juror: a(7), choice: "0" })),
      at(2320, res("RoundSettled", { disputeId: "1", round: "2", appealRound: "1", choice: "0", appealEnd: "2370" })),
      at(2380, res("DisputeFinalized", { disputeId: "1", choice: "0" })),
      at(2380, event("MarketFinalized", { marketId: "1", outcome: "0" })),
      at(2390, res("VoteSettled", { disputeId: "1", round: "0", juror: a(8), slash: "5", reward: "0" })),
      at(2390, res("VoteSettled", { disputeId: "1", round: "2", juror: a(7), slash: "0", reward: "7" })),
      // the final-round credit settlement repeats the event with zero amounts
      at(2391, res("VoteSettled", { disputeId: "1", round: "2", juror: a(7), slash: "0", reward: "0" })),
    ],
    alpha, UNIT_6,
  );
  assert.deepEqual(p.proposals.get("1"), {
    marketId: "1",
    proposer: a(5),
    outcome: "YES",
    bondMicros: "5000000",
    challengeEnd: 2160,
    evidenceHash: h(11),
    evidenceUri: "ipfs://evidence",
    proposedAt: 2100,
  });
  const d = p.disputes.get("1")!;
  assert.deepEqual(d, {
    disputeId: "1",
    marketId: "1",
    kind: "RESULT",
    ground: 0,
    challenger: a(6),
    evidenceHash: h(12),
    claim: 1,
    appeals: [{ appellant: a(5), choice: 0 }],
    currentRound: 2,
    appealRound: 1,
    settled: true,
    timedOut: false,
    finalChoice: 0,
  });
  assert.equal(p.rounds.size, 3);
  assert.deepEqual(p.rounds.get("1:0"), {
    disputeId: "1",
    round: 0,
    level: 0,
    snapshotAt: 2109,
    commitEnd: 2110 + alpha.commitSeconds,
    revealEnd: 2110 + alpha.commitSeconds + alpha.revealSeconds,
    appealEnd:
      2110 + alpha.commitSeconds + alpha.revealSeconds + alpha.appealSeconds,
    committedWeight: "150",
    revealedWeight: ["0", "100", "0"],
    committers: 2,
    revealers: 1,
    leadingChoice: 0,
    restarted: true,
    settled: true,
    creditThreshold: 0,
  });
  const second = p.rounds.get("1:1")!;
  assert.equal(second.snapshotAt, 2174);
  assert.equal(second.level, 0);
  assert.deepEqual(second.revealedWeight, ["0", "150", "0"]);
  assert.equal(second.leadingChoice, 1);
  assert.equal(second.restarted, false);
  assert.equal(second.settled, true);
  const third = p.rounds.get("1:2")!;
  assert.equal(third.level, 1);
  assert.equal(third.leadingChoice, 0);
  assert.deepEqual(third.revealedWeight, ["100", "0", "0"]);
  assert.equal(third.appealEnd, 2370);
  // a vote's choice stays null until its reveal event
  assert.equal(p.votes.get(`1:0:${a(7)}`)?.choice, 1);
  assert.deepEqual(p.votes.get(`1:0:${a(8)}`), {
    disputeId: "1",
    round: 0,
    juror: a(8),
    weight: "50",
    revealed: false,
    choice: null,
    settled: true,
    slashed: "5",
    reward: "0",
  });
  assert.deepEqual(p.votes.get(`1:2:${a(7)}`), {
    disputeId: "1",
    round: 2,
    juror: a(7),
    weight: "100",
    revealed: true,
    choice: 0,
    settled: true,
    slashed: "0",
    reward: "7",
  });
  assert.equal(p.markets.get("1")?.finalOutcome, "YES");
});

test("a vote has no choice before its reveal and a timeout settles the dispute", () => {
  const events = [
    ...base(),
    ...proposed("0").map((e) => at(2100, e)),
    ...dispute().map((e) => at(2110, e)),
    at(2120, res("VoteCommitted", { disputeId: "1", round: "0", juror: a(7), weight: "100" })),
  ];
  const sealed = foldProtocolEvents(events, alpha, UNIT_6);
  assert.equal(sealed.votes.get(`1:0:${a(7)}`)?.choice, null);
  assert.equal(sealed.votes.get(`1:0:${a(7)}`)?.revealed, false);
  const timedOut = foldProtocolEvents(
    [
      ...events,
      at(4000, res("TimeoutFinalized", { id: "1", returnedBond: "10000000", forfeitedBonds: "0" })),
      at(4000, event("MarketFinalized", { marketId: "1", outcome: "2" })),
    ],
    alpha, UNIT_6,
  );
  const d = timedOut.disputes.get("1")!;
  assert.equal(d.settled, true);
  assert.equal(d.timedOut, true);
  assert.equal(d.finalChoice, null);
  // Every bond is returned at a timeout (forfeitedBonds is always 0), so no bond amount enters the folded state.
  assert.equal(timedOut.markets.get("1")?.finalOutcome, "INVALID");
  assert.throws(() =>
    foldProtocolEvents([
      ...events,
      res("VoteCommitted", { disputeId: "1", round: "0", juror: a(7), weight: "1" }),
    ], alpha, UNIT_6),
  );
});

test("a timeout after a decided round projects as a finalized dispute, and its abandoned votes settle", () => {
  const p = foldProtocolEvents(
    [
      ...base(),
      ...proposed("0").map((e) => at(2100, e)),
      ...dispute().map((e) => at(2110, e)),
      at(2120, res("VoteCommitted", { disputeId: "1", round: "0", juror: a(7), weight: "100" })),
      at(2150, res("VoteRevealed", { disputeId: "1", round: "0", juror: a(7), choice: "1" })),
      at(2180, res("RoundSettled", { disputeId: "1", round: "0", appealRound: "0", choice: "1", appealEnd: "2205" })),
      at(2190, res("Appealed", { disputeId: "1", round: "1", appealRound: "1", appellant: a(5), bond: "10000000", choice: "0" })),
      at(2195, res("VoteCommitted", { disputeId: "1", round: "1", juror: a(8), weight: "50" })),
      at(4000, event("MarketFinalized", { marketId: "1", outcome: "1" })),
      at(4000, res("DisputeFinalized", { disputeId: "1", choice: "1" })),
      // The round the deadline cut off: its withheld reveal is slashed to the treasury.
      at(4010, res("VoteSettled", { disputeId: "1", round: "1", juror: a(8), slash: "5", reward: "0" })),
    ],
    alpha, UNIT_6,
  );
  const d = p.disputes.get("1")!;
  assert.deepEqual([d.settled, d.timedOut, d.finalChoice, d.currentRound], [true, false, 1, 1]);
  assert.equal(p.rounds.get("1:1")?.settled, false);
  assert.equal(p.votes.get(`1:1:${a(8)}`)?.slashed, "5");
  assert.equal(p.markets.get("1")?.finalOutcome, "NO");
});

// The timeout stops after the ruling: no MarketFinalized and no TimeoutFinalized follow in that transaction.
test("a rejected creation challenge finalized at the timeout reopens the market on its shifted schedule", () => {
  const p = foldProtocolEvents(
    [
      created(),
      event("CreationChallenged", { marketId: "1" }),
      at(1010, res("DisputeOpened", { disputeId: "1", marketId: "1", challenger: a(6), kind: "0", bond: "5000000", ground: "0", evidenceHash: h(12), claim: "1" })),
      at(1040, res("VoteCommitted", { disputeId: "1", round: "0", juror: a(7), weight: "100" })),
      at(1070, res("VoteRevealed", { disputeId: "1", round: "0", juror: a(7), choice: "0" })),
      at(1100, res("RoundSettled", { disputeId: "1", round: "0", appealRound: "0", choice: "0", appealEnd: "1125" })),
      at(4000, opened({ openAt: "4000", closeAt: "5000", proposalDeadline: "6000", hardDeadline: "7000" })),
      at(4000, event("CreationResolved", { marketId: "1", upheld: false, challenger: a(6), bond: "0", jurorCut: "0" })),
      at(4000, res("DisputeFinalized", { disputeId: "1", choice: "0" })),
    ],
    alpha, UNIT_6,
  );
  const d = p.disputes.get("1")!;
  assert.deepEqual([d.settled, d.timedOut, d.finalChoice], [true, false, 0]);
  const m = p.markets.get("1")!;
  assert.deepEqual([m.state, m.finalOutcome, m.creationChallenged], ["OPEN", null, false]);
  assert.deepEqual([m.openAt, m.closeAt, m.proposalDeadline, m.hardDeadline], [4000, 5000, 6000, 7000]);
});

test("CreationResolved(false) opens a market that is still PENDING and leaves a market MarketOpened already opened", () => {
  const resolved = at(1100, event("CreationResolved", { marketId: "1", upheld: false, challenger: a(6), bond: "0", jurorCut: "0" }));
  const pending = foldProtocolEvents([created(), event("CreationChallenged", { marketId: "1" }), resolved], alpha, UNIT_6);
  assert.deepEqual([pending.markets.get("1")?.state, pending.markets.get("1")?.creationChallenged], ["OPEN", false]);
  const opened = foldProtocolEvents(
    [created(), event("CreationChallenged", { marketId: "1" }), at(1090, event("MarketOpened", { marketId: "1", openAt: "1090" })), resolved],
    alpha, UNIT_6,
  );
  assert.equal(opened.markets.get("1")?.state, "OPEN");
});

test("round credit threshold follows the finalized-market phase-in", () => {
  const opened = foldProtocolEvents(
    [...base(), ...proposed("0"), ...dispute()],
    { ...alpha, phaseInFinalizedMarkets: 0, roundCreditThreshold: [3, 5, 10, 20] }, UNIT_6,
  );
  assert.equal(opened.rounds.get("1:0")?.creditThreshold, 3);
  const early = foldProtocolEvents(
    [...base(), ...proposed("0"), ...dispute()],
    { ...alpha, phaseInFinalizedMarkets: 1, roundCreditThreshold: [3, 5, 10, 20] }, UNIT_6,
  );
  assert.equal(early.rounds.get("1:0")?.creditThreshold, 0);
});

// A market counts toward the phase-in the way BlinkMarkets.finalize counts it. The next generation (its manifest has
// minTakerFee) counts it only when the fees paid by others, times 200 and capped at maxPayout, reach creditUnit;
// p2-alpha-1 counts every FINAL market. Market 1 is finalized, market 2 is then disputed: its round shows the count.
for (const [label, unit] of [
  ["6 decimals", UNIT_6],
  ["18 decimals", UNIT_18],
] as const)
describe(`phase-in counts markets as the contract does, with ${label}`, () => {
  // The amounts below are written at 6 decimals; `k` carries them to the unit under test.
  const k = unit / UNIT_6;
  const p2Alpha1 = (() => {
    const { keeperReward: _k, minTakerFee: _f, makerFeeShareBps: _m, ...old } = presets.alpha;
    return { ...old, resolutionRules: "p2-alpha-1" as const };
  })();
  const gated = { phaseInFinalizedMarkets: 1, roundCreditThreshold: [3, 5, 10, 20] as [number, number, number, number] };
  const next = { ...alpha, ...gated, creditUnit: String(10_000_000n * k) };
  const secondMarket = () => {
    const c = created();
    return { ...c, args: { ...c.args, marketId: "2", creator: a(8) } };
  };
  // quantity at priceBps: the taker pays the fee, the maker pays 25% of the rate on the notional (floor 1,000).
  const trade = (taker: string, quantity: string, priceBps: string, fee: string, makerFee: string, digest: number) => [
    event("MakerFeeCharged", { marketId: "1", maker: a(2), fee: String(BigInt(makerFee) * k) }),
    event("QuoteFilled", {
      marketId: "1",
      digest: h(digest),
      maker: a(2),
      taker,
      side: "0",
      quantity,
      priceBps,
      takerCost: String(BigInt(quantity) * BigInt(priceBps) * (unit / 10_000n)),
      makerCost: String(BigInt(quantity) * unit - BigInt(quantity) * BigInt(priceBps) * (unit / 10_000n)),
      fee: String(BigInt(fee) * k),
    }),
  ];
  // market1 is a thunk: events take their log index when built, and the base must come first.
  const roundThreshold = (market1: () => ProtocolEvent[], rules: FoldParams) =>
    foldProtocolEvents(
      [
        ...base(),
        event("MakerDeposited", { maker: a(2), amount: String(10_000_000n * k) }),
        ...market1(),
        event("MarketFinalized", { marketId: "1", outcome: "0" }),
        secondMarket(),
        event("MarketOpened", { marketId: "2", openAt: "1001" }),
        res("Proposed", { id: "2", proposer: a(5), outcome: "0", bond: "5000000", challengeEnd: "2160", evidenceHash: h(11), evidenceURI: "ipfs://evidence" }),
        event("MarketProposed", { marketId: "2" }),
        res("DisputeOpened", { disputeId: "1", marketId: "2", challenger: a(6), kind: "1", bond: "5000000", ground: "0", evidenceHash: h(12), claim: "1" }),
        event("MarketDisputed", { marketId: "2" }),
      ],
      rules,
      unit,
    ).rounds.get("1:0")?.creditThreshold;

  test("an untraded FINAL market does not count in the next generation but does in p2-alpha-1", () => {
    assert.equal(roundThreshold(() => [], { ...next }), 0);
    assert.equal(roundThreshold(() => [], { ...p2Alpha1, ...gated }), 3);
  });

  test("a market whose outside fees reach one credit unit counts", () => {
    // 10 shares at 6000: taker fee 60,000 and maker fee 25,000 from other addresses: 85,000 x 200 = 17e6 >= 10e6.
    assert.equal(roundThreshold(() => trade(a(4), "10", "6000", "60000", "25000", 21), next), 3);
  });

  test("dust trading does not count", () => {
    // 1 share at 1 bps: the 1,000 floor and the 2,500 maker fee: 3,500 x 200 = 700,000 < 10e6.
    assert.equal(roundThreshold(() => trade(a(4), "1", "1", "1000", "2500", 22), next), 0);
  });

  test("the creator's own and the proposer's own fees do not count", () => {
    // The creator takes: only the maker's 25,000 is outside (5e6 < 10e6).
    assert.equal(roundThreshold(() => trade(a(1), "10", "6000", "60000", "25000", 23), next), 0);
    // Fees from others of 17e6 of basis do not reach a credit unit of 100e6.
    assert.equal(roundThreshold(() => trade(a(4), "10", "6000", "60000", "25000", 24), { ...next, creditUnit: String(100_000_000n * k) }), 0);
  });

  test("the maker fee tips a market over the credit unit", () => {
    // 10 shares at 4000: the taker fee 40,000 x 200 = 8e6 is below 10e6; with the maker's 25,000 it is 13e6.
    assert.equal(roundThreshold(() => trade(a(4), "10", "4000", "40000", "25000", 27), next), 3);
    // The same trade with no maker share stays below the credit unit.
    assert.equal(roundThreshold(() => trade(a(4), "10", "4000", "40000", "25000", 28), { ...next, makerFeeShareBps: 0 }), 0);
  });

  test("the maker fee follows the manifest's share", () => {
    // Without a maker share the maker's fee is zero: 60,000 x 200 = 12e6 still counts, 40,000 x 200 = 8e6 does not.
    const noShare = { ...next, makerFeeShareBps: 0 };
    assert.equal(roundThreshold(() => trade(a(4), "10", "6000", "60000", "0", 25), noShare), 3);
    assert.equal(roundThreshold(() => trade(a(4), "10", "4000", "40000", "0", 26), noShare), 0);
  });
});

// R-1: a credited round whose eligible stake cannot reach the level-0 quorum starts without the gate, and the contract
// says so with CreditGateLifted, right after the event that created the round.
test("CreditGateLifted sets the threshold of the round the contract started without its gate", () => {
  const rules = { ...alpha, phaseInFinalizedMarkets: 0, roundCreditThreshold: [3, 5, 10, 20] as [number, number, number, number] };
  const lead = [
    ...base(),
    ...proposed("0"),
    ...dispute().map((e) => at(2110, e)),
    at(2120, res("VoteCommitted", { disputeId: "1", round: "0", juror: a(7), weight: "100" })),
    at(2150, res("VoteRevealed", { disputeId: "1", round: "0", juror: a(7), choice: "1" })),
    at(2175, res("RoundSettled", { disputeId: "1", round: "0", appealRound: "0", choice: "1", appealEnd: "2265" })),
  ];
  const appealed = res("Appealed", { disputeId: "1", round: "1", appealRound: "1", appellant: a(5), bond: "10000000", choice: "0" });
  const lifted = res("CreditGateLifted", { disputeId: "1", round: "1", appealRound: "1" });
  assert.equal(foldProtocolEvents([...lead, at(2250, appealed)], rules, UNIT_6).rounds.get("1:1")?.creditThreshold, 5);
  const p = foldProtocolEvents([...lead, at(2250, appealed), at(2250, lifted)], rules, UNIT_6);
  assert.equal(p.rounds.get("1:1")?.creditThreshold, 0);
  assert.equal(p.rounds.get("1:0")?.creditThreshold, 3); // an earlier round keeps its own
  assert.equal(p.rounds.get("1:1")?.level, 1);
  // the event carries no other projection effect
  assert.equal(p.disputes.get("1")?.currentRound, 1);
  assert.equal(p.rounds.get("1:1")?.settled, false);
});

test("CreditGateLifted follows DisputeOpened and RoundRestarted for the first and a restarted round", () => {
  const rules = { ...alpha, phaseInFinalizedMarkets: 0, roundCreditThreshold: [3, 5, 10, 20] as [number, number, number, number] };
  const opened = foldProtocolEvents(
    [...base(), ...proposed("0"), ...dispute(), res("CreditGateLifted", { disputeId: "1", round: "0", appealRound: "0" })],
    rules, UNIT_6,
  );
  assert.equal(opened.rounds.get("1:0")?.creditThreshold, 0);
  const restarted = foldProtocolEvents(
    [
      ...base(),
      ...proposed("0"),
      ...dispute(),
      at(2175, res("RoundRestarted", { disputeId: "1", round: "1", appealRound: "0", snapshotAt: "2174" })),
      at(2175, res("CreditGateLifted", { disputeId: "1", round: "1", appealRound: "0" })),
    ],
    rules, UNIT_6,
  );
  assert.equal(restarted.rounds.get("1:0")?.creditThreshold, 3);
  assert.equal(restarted.rounds.get("1:1")?.creditThreshold, 0);
});

test("CreditGateLifted that names no live gated round is an invariant break", () => {
  const rules = { ...alpha, phaseInFinalizedMarkets: 0, roundCreditThreshold: [3, 5, 10, 20] as [number, number, number, number] };
  const lead = [...base(), ...proposed("0"), ...dispute()];
  const lift = (args: ProtocolEvent["args"]) => () =>
    foldProtocolEvents([...lead, res("CreditGateLifted", args)], rules, UNIT_6);
  assert.throws(lift({ disputeId: "2", round: "0", appealRound: "0" }), /unknown dispute/);
  assert.throws(lift({ disputeId: "1", round: "1", appealRound: "0" }), /not the current round/);
  assert.throws(lift({ disputeId: "1", round: "0", appealRound: "1" }), /level/);
  // a second lift, or one for a round that never had a gate, has nothing to lift
  assert.throws(
    () =>
      foldProtocolEvents(
        [
          ...lead,
          res("CreditGateLifted", { disputeId: "1", round: "0", appealRound: "0" }),
          res("CreditGateLifted", { disputeId: "1", round: "0", appealRound: "0" }),
        ],
        rules, UNIT_6,
      ),
    /no credit gate/,
  );
  assert.throws(
    () =>
      foldProtocolEvents([...lead, res("CreditGateLifted", { disputeId: "1", round: "0", appealRound: "0" })], {
        ...rules,
        phaseInFinalizedMarkets: 1,
      }, UNIT_6),
    /no credit gate/,
  );
});

// Pool 1001 leaves dust: creator 250, resolution 150 (tip 7), jurors 150, bounty 150, treasury 301.
const feePool = (fee = "1001") =>
  event("QuoteFilled", {
    marketId: "1",
    digest: h(5),
    maker: a(2),
    taker: a(4),
    side: "0",
    quantity: "1",
    priceBps: "6000",
    takerCost: "600000",
    makerCost: "400000",
    fee,
  });
const distributed = (amount = "1001", keeperTip = "7") =>
  event("FeesDistributed", { marketId: "1", amount, keeper: a(9), keeperTip });
// middle is a thunk: events take their log index when built, and the base must come first.
const withFees = (middle: () => ProtocolEvent[], tip?: string, stake = true) => [
  ...base(),
  ...(stake ? [jur("Staked", { juror: a(7), amount: "1000" })] : []),
  event("MakerDeposited", { maker: a(2), amount: "10000000" }),
  feePool(),
  ...middle(),
  distributed("1001", tip),
];
const total = (f: Record<string, unknown>) =>
  ["treasury", "creator", "resolution", "keeperTip", "jurors", "bounty"]
    .map((k) => BigInt(f[k] as string))
    .reduce((x, y) => x + y, 0n);

test("fee breakdown recomputes FeesDistributed: proposal won", () => {
  const f = foldProtocolEvents(
    withFees(() => [
      ...proposed("0"),
      event("MarketFinalized", { marketId: "1", outcome: "0" }),
    ]),
    alpha, UNIT_6,
  ).fees.get("1")!;
  assert.deepEqual(f, {
    marketId: "1",
    poolMicros: "1001",
    treasury: "301",
    creator: "250",
    resolution: "143",
    keeperTip: "7",
    keeper: a(9),
    jurors: "300", // the juror share plus the unclaimed bounty share
    bounty: "0",
    bountyWinner: null,
  });
  assert.equal(total(f), 1001n);
});

test("fee breakdown recomputes FeesDistributed: proposal lost sends the resolution share to jurors, bounty paid", () => {
  const f = foldProtocolEvents(
    withFees(() => [
      ...proposed("0"),
      ...dispute(),
      res("DisputeFinalized", { disputeId: "1", choice: "1" }),
      event("MarketFinalized", { marketId: "1", outcome: "1" }),
    ]),
    alpha, UNIT_6,
  ).fees.get("1")!;
  assert.deepEqual(f, {
    marketId: "1",
    poolMicros: "1001",
    treasury: "301",
    creator: "250",
    resolution: "0",
    keeperTip: "7",
    keeper: a(9),
    jurors: String(150 + 143),
    bounty: "150",
    bountyWinner: a(6),
  });
  assert.equal(total(f), 1001n);
});

test("fee breakdown of a p2-alpha-1 deployment: INVALID sends the creator share to jurors", () => {
  const f = foldProtocolEvents(
    withFees(() => [
      ...proposed("0"),
      ...dispute(),
      res("TimeoutFinalized", { id: "1", returnedBond: "0", forfeitedBonds: "0" }),
      event("MarketFinalized", { marketId: "1", outcome: "2" }),
    ]),
    { ...alpha, resolutionRules: "p2-alpha-1" }, UNIT_6,
  ).fees.get("1")!;
  assert.equal(f.creator, "0");
  assert.equal(f.resolution, "0");
  assert.equal(f.bounty, "0");
  assert.equal(f.bountyWinner, null);
  assert.equal(f.jurors, String(150 + 250 + 143 + 150));
  assert.equal(total(f), 1001n);
});

test("fee breakdown: a failed challenge pays the proposer, not the bounty", () => {
  const f = foldProtocolEvents(
    withFees(() => [
      ...proposed("0"),
      ...dispute(),
      res("DisputeFinalized", { disputeId: "1", choice: "0" }),
      event("MarketFinalized", { marketId: "1", outcome: "0" }),
    ]),
    alpha, UNIT_6,
  ).fees.get("1")!;
  assert.equal(f.resolution, "143");
  assert.equal(f.bounty, "0");
  assert.equal(f.bountyWinner, null);
  assert.equal(f.jurors, String(150 + 150));
  assert.equal(total(f), 1001n);
});

test("fee breakdown: with no juror stake the juror allocation is forwarded to the treasury", () => {
  const f = foldProtocolEvents(
    withFees(
      () => [...proposed("0"), event("MarketFinalized", { marketId: "1", outcome: "0" })],
      undefined,
      false,
    ),
    alpha, UNIT_6,
  ).fees.get("1")!;
  // The same pool as the proposal-won case: the 300 for jurors moves to the treasury (301 + 300).
  assert.equal(f.jurors, "0");
  assert.equal(f.treasury, "601");
  assert.equal(f.resolution, "143");
  assert.equal(total(f), 1001n);
  // Stake that was unstaked before the distribution counts as none.
  const unstaked = foldProtocolEvents(
    [
      ...base(),
      jur("Staked", { juror: a(7), amount: "1000" }),
      jur("UnstakeRequested", { juror: a(7), amount: "1000", unlockAt: "2000" }),
      event("MakerDeposited", { maker: a(2), amount: "10000000" }),
      feePool(),
      ...proposed("0"),
      event("MarketFinalized", { marketId: "1", outcome: "0" }),
      distributed(),
    ],
    alpha, UNIT_6,
  );
  assert.equal(unstaked.fees.get("1")?.jurors, "0");
});

test("fee breakdown refuses a keeper tip the parameters do not give", () => {
  assert.throws(
    () =>
      foldProtocolEvents(
        withFees(
          () => [
            ...proposed("0"),
            event("MarketFinalized", { marketId: "1", outcome: "0" }),
          ],
          "8",
        ),
        alpha, UNIT_6,
      ),
    /keeper tip/,
  );
});

test("an EligibilityChanged event has no projection effect", () => {
  const events = [
    at(1000, jur("Staked", { juror: a(7), amount: "100" })),
    at(1100, jur("RewardNotified", { from: a(1), amount: "604800", rewardPerToken: "0" })),
  ];
  const before = foldProtocolEvents(events, presets.baseSepolia, UNIT_6);
  const after = foldProtocolEvents([
    ...events,
    at(1200, jur("EligibilityChanged", { juror: a(7), mask: "3" })),
    // a juror that never staked gets no ledger from it either
    at(1201, jur("EligibilityChanged", { juror: a(9), mask: "0" })),
  ], presets.baseSepolia, UNIT_6);
  assert.deepEqual(after.jurors, before.jurors);
  assert.deepEqual(after.rewardPool, before.rewardPool);
  assert.equal(after.jurors.has(a(9)), false);
});

test("juror unstake and rewards", () => {
  const p = foldProtocolEvents([
    at(1000, jur("Staked", { juror: a(7), amount: "100" })),
    at(1000, jur("Staked", { juror: a(8), amount: "300" })),
    // 604800 over the 7 day stream is exactly 1e18 per second
    at(1100, jur("RewardNotified", { from: a(1), amount: "604800", rewardPerToken: "0" })),
    at(1200, jur("UnstakeRequested", { juror: a(7), amount: "40", unlockAt: "1500" })),
    at(1210, jur("VoteLocked", { juror: a(7), openVotes: "1" })),
    at(1200, jur("Slashed", { juror: a(7), requested: "70", slashed: "70", to: a(1) })),
  ], presets.baseSepolia, UNIT_6);
  assert.deepEqual(p.jurors.get(a(7)), {
    address: a(7),
    staked: "0",
    pendingUnstake: "30",
    unstakeReadyAt: 1500,
    openVotes: 1,
    rewardsOwed: "25",
    rewardPaid: "250000000000000000000000000000000000",
  });
  const settled = foldProtocolEvents([
    at(1000, jur("Staked", { juror: a(7), amount: "100" })),
    at(1000, jur("Staked", { juror: a(8), amount: "300" })),
    at(1100, jur("RewardNotified", { from: a(1), amount: "604800", rewardPerToken: "0" })),
    at(1200, jur("UnstakeRequested", { juror: a(7), amount: "40", unlockAt: "1500" })),
    at(1210, jur("VoteUnlocked", { juror: a(7), openVotes: "0" })),
    at(1500, jur("UnstakeWithdrawn", { juror: a(7), amount: "40" })),
    at(1300, jur("RewardsClaimed", { juror: a(8), amount: "158" })),
  ], presets.baseSepolia, UNIT_6);
  const a7 = settled.jurors.get(a(7))!;
  assert.equal(a7.staked, "60");
  assert.equal(a7.pendingUnstake, "0");
  assert.equal(a7.unstakeReadyAt, 0);
  assert.equal(a7.openVotes, 0);
  // 25 settled at the unstake request; a juror is credited only what the stream gave them
  assert.equal(a7.rewardsOwed, "25");
  assert.equal(settled.jurors.get(a(8))?.rewardsOwed, "0");
  assert.equal(settled.rewardPool.get("pool")?.totalStaked, "360");
  assert.throws(() =>
    foldProtocolEvents([
      at(1000, jur("Staked", { juror: a(7), amount: "10" })),
      at(1001, jur("UnstakeRequested", { juror: a(7), amount: "11", unlockAt: "1500" })),
    ], presets.baseSepolia, UNIT_6),
  );
});

// The next generation's RewardNotified carries the stream the contract holds after the top-up
// (BlinkJurors.rewardRate, scaled by 1e18, and periodFinish); the fold copies it. The numbers are the
// contract's for one 100-token juror and the 604.8 bUSD reward of the Foundry reward-stream tests.
describe("RewardNotified carrying the reward stream", () => {
  const R = "604800000";
  const staked = at(1000, jur("Staked", { juror: a(7), amount: (100n * 10n ** 18n).toString() }));
  const notified = (
    seconds: number,
    amount: string,
    rewardPerToken: string,
    stream?: { rewardRate: string; periodFinish: string },
  ) => at(seconds, jur("RewardNotified", { from: a(9), amount, rewardPerToken, ...stream }));
  const first = notified(1100, R, "0", { rewardRate: "1000000000000000000000", periodFinish: "605900" });
  // Folds the stream, then a settling top-up of one wei of stake at `settleAt` credits the juror.
  const folded = (events: ProtocolEvent[], settleAt: number) =>
    foldProtocolEvents([staked, ...events, at(settleAt, jur("Staked", { juror: a(7), amount: "1" }))], alpha, UNIT_6);

  test("a fresh stream", () => {
    const p = foldProtocolEvents([staked, first], alpha, UNIT_6);
    const pool = p.rewardPool.get("pool")!;
    assert.equal(pool.rate, "1000000000000000000000");
    assert.equal(pool.periodFinish, 605900);
    assert.equal(pool.lastUpdate, 1100);
    assert.equal(folded([first], 605900).jurors.get(a(7))?.rewardsOwed, "604800000");
  });

  test("a top-up in a running stream keeps the end and raises the rate", () => {
    const top = notified(303500, R, "3024000000000000000000000", {
      rewardRate: "3000000000000000000000",
      periodFinish: "605900",
    });
    const pool = foldProtocolEvents([staked, first, top], alpha, UNIT_6).rewardPool.get("pool")!;
    assert.equal(pool.rate, "3000000000000000000000");
    assert.equal(pool.periodFinish, 605900);
    assert.equal(pool.lastUpdate, 303500);
    // 604.8 + 604.8 bUSD, all of it streamed by the kept end
    assert.equal(folded([first, top], 605900).jurors.get(a(7))?.rewardsOwed, "1209600000");
  });

  test("a top-up with less than a day left moves the end to a day out", () => {
    const top = notified(602300, "24000000", "6012000000000000000000000", {
      rewardRate: "319444444444444444444",
      periodFinish: "688700",
    });
    const pool = foldProtocolEvents([staked, first, top], alpha, UNIT_6).rewardPool.get("pool")!;
    assert.equal(pool.rate, "319444444444444444444");
    assert.equal(pool.periodFinish, 688700);
    // 604.8 + 24 bUSD, less the one micro the contract's floors give up
    assert.equal(folded([first, top], 688700).jurors.get(a(7))?.rewardsOwed, "628799999");
  });

  test("the event's rewardPerToken replaces the simulated accumulator", () => {
    // The simulation reaches 3024000000000000000000000 at 303500; the event is one wei below it.
    const top = notified(303500, R, "3023999999999999999999999", {
      rewardRate: "3000000000000000000000",
      periodFinish: "605900",
    });
    const pool = foldProtocolEvents([staked, first, top], alpha, UNIT_6).rewardPool.get("pool")!;
    assert.equal(pool.rewardPerToken, "3023999999999999999999999");
  });

  test("a p2-alpha-1 event without the fields still restarts a seven-day stream", () => {
    const old = (seconds: number, amount: string, rpt: string) => notified(seconds, amount, rpt);
    const pool = foldProtocolEvents(
      [staked, old(1100, R, "0"), old(303500, R, "3024000000000000000000000")],
      alpha, UNIT_6,
    ).rewardPool.get("pool")!;
    // leftover 302400 s of 1e21 plus the new reward, over a full 604800 s
    assert.equal(pool.rate, "1500000000000000000000");
    assert.equal(pool.periodFinish, 303500 + 604_800);
    assert.equal(folded([old(1100, R, "0"), old(303500, R, "3024000000000000000000000")], 605900).jurors.get(a(7))?.rewardsOwed, "756000000");
  });

  test("one of the two fields without the other is refused", () => {
    assert.throws(
      () => foldProtocolEvents([staked, notified(1100, R, "0", { rewardRate: "1000000000000000000000" } as never)], alpha, UNIT_6),
      /rewardRate and periodFinish/,
    );
    assert.throws(
      () => foldProtocolEvents([staked, notified(1100, R, "0", { periodFinish: "605900" } as never)], alpha, UNIT_6),
      /rewardRate and periodFinish/,
    );
  });
});

// An independent model of BlinkJurors' reward stream for one staker, including the silent settles
// (a zero-value claimRewards emits no event) that an event-derived fold cannot see.
function contractRewards(silentAt: number[]) {
  const E18 = 10n ** 18n,
    stake = 100n * E18,
    rate = (302_400n * E18) / 604_800n; // notified at t=1000
  let paid = 0n,
    rewards = 0n,
    last = 1000;
  const settle = (t: number) => {
    const rpt = (BigInt(t - 1000) * rate * E18) / stake;
    rewards += (stake * (rpt - paid)) / (E18 * E18);
    paid = rpt;
    last = t;
  };
  for (const t of silentAt) settle(t);
  return { settle, rewards: () => rewards, last: () => last };
}

test("juror rewards: silent zero-value claims leave under one micro each, and the next claim resyncs exactly", () => {
  const stakeEvent = jur("Staked", { juror: a(7), amount: (100n * 10n ** 18n).toString() });
  const notify = jur("RewardNotified", { from: a(9), amount: "302400", rewardPerToken: "0" });
  const silent = [1001, 1002]; // claimRewards with nothing owed: settles, emits nothing
  const model = contractRewards(silent);
  // A later evented settle (a one-wei top-up of the stake) at 1003.
  const top = at(1003, jur("Staked", { juror: a(7), amount: "1" }));
  const folded = foldProtocolEvents([at(1000, stakeEvent), at(1000, notify), top], alpha, UNIT_6);
  model.settle(1003);
  const gap = BigInt(folded.jurors.get(a(7))!.rewardsOwed) - model.rewards();
  assert.equal(model.rewards(), 0n);
  assert.ok(gap > 0n && gap < BigInt(silent.length), "fold is ahead of the contract by less than 1 micro per silent call");
  // The stream ends at 1000 + 604800; the claim pays the contract value and the fold resets to 0.
  const end = 1000 + 604_800;
  const claimModel = contractRewards(silent);
  claimModel.settle(1003);
  claimModel.settle(end);
  const paidAmount = claimModel.rewards();
  assert.ok(paidAmount > 0n);
  const claimed = foldProtocolEvents(
    [
      at(1000, stakeEvent),
      at(1000, notify),
      top,
      at(end, jur("RewardsClaimed", { juror: a(7), amount: paidAmount.toString() })),
    ],
    alpha, UNIT_6,
  );
  assert.equal(claimed.jurors.get(a(7))?.rewardsOwed, "0");
});

// ---- The unit of the deployment: 6-decimal bUSD (p2-alpha-1) and an 18-decimal share ----
const units = [
  ["6 decimals", UNIT_6],
  ["18 decimals", UNIT_18],
] as const;
// 10 outcome shares of YES at 6000 bps: the taker pays 6 units, the maker 4, the fee is 1% of 6 units.
const fillIn = (unit: bigint, maker = a(2), digest = h(5)) =>
  event("QuoteFilled", {
    marketId: "1",
    digest,
    maker,
    taker: a(4),
    side: "0",
    quantity: "10",
    priceBps: "6000",
    takerCost: String(6n * unit),
    makerCost: String(4n * unit),
    fee: String((6n * unit) / 100n),
  });
const filledIn = (unit: bigint) => [
  created(),
  event("MarketOpened", { marketId: "1", openAt: "1001" }),
  event("MakerDeposited", { maker: a(2), amount: String(10n * unit) }),
  fillIn(unit),
];

for (const [label, unit] of units) {
  test(`a fill folds with ${label}, and refuses the amounts of the other unit`, () => {
    const p = foldProtocolEvents(filledIn(unit), alpha, unit);
    assert.equal(p.markets.get("1")?.escrowMicros, String(10n * unit));
    assert.equal(p.markets.get("1")?.feePoolMicros, String((6n * unit) / 100n));
    assert.equal(p.makers.get(a(2))?.freeMicros, String(6n * unit));
    assert.equal(p.fills.get(h(5))?.takerCost, String(6n * unit));
    const other = unit === UNIT_6 ? UNIT_18 : UNIT_6;
    assert.throws(
      () => foldProtocolEvents([...filledIn(unit).slice(0, 3), fillIn(other)], alpha, unit),
      /inconsistent fill/,
    );
  });

  // INVALID refunds each side what its shares cost (6 and 4 units here); a p2-alpha-1 deployment pays half a unit a share.
  const p2Alpha1 = { ...alpha, resolutionRules: "p2-alpha-1" as const };
  for (const [outcome, taker, maker, rules] of [
    ["YES", 10n, 0n, alpha],
    ["NO", 0n, 10n, alpha],
    ["INVALID", 6n, 4n, alpha],
    ["INVALID under p2-alpha-1", 5n, 5n, p2Alpha1],
  ] as const)
    test(`a redemption after ${outcome} folds with ${label}`, () => {
      const code = String(["YES", "NO", "INVALID"].indexOf(outcome.split(" ")[0]!));
      const settled = [
        ...filledIn(unit),
        event("MarketProposed", { marketId: "1" }),
        event("MarketFinalized", { marketId: "1", outcome: code }),
      ];
      const redeem = (account: string, yes: string, no: string, payout: bigint) =>
        event("PositionRedeemed", { marketId: "1", account, yes, no, payout: String(payout) });
      const redeemed = [
        redeem(a(4), "10", "0", taker * unit),
        redeem(a(2), "0", "10", maker * unit),
      ];
      const p = foldProtocolEvents([...settled, ...redeemed], rules, unit);
      assert.equal(p.markets.get("1")?.escrowMicros, "0");
      assert.equal(p.positions.get("1:" + a(4))?.redeemedPayoutMicros, String(taker * unit));
      assert.equal(p.positions.get("1:" + a(2))?.redeemedPayoutMicros, String(maker * unit));
      const other = unit === UNIT_6 ? UNIT_18 : UNIT_6;
      assert.throws(
        () => foldProtocolEvents([...settled, redeem(a(4), "10", "0", taker * other + 1n)], rules, unit),
        /payout mismatch/,
      );
      if (taker > 0n)
        assert.throws(
          () => foldProtocolEvents([...settled, redeem(a(4), "10", "0", taker * other)], rules, unit),
          /payout mismatch/,
        );
    });
}
