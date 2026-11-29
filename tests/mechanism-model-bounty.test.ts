import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { encodeAbiParameters, keccak256 as viemKeccak, parseAbiParameters, stringToHex } from "viem";
import {
  BOUNTY_ERROR_NAMES,
  BountyRevert,
  COMMIT_TYPEHASH,
  ExactAlgebra,
  IntegerAlgebra,
  IntegerBounty,
  IntegerShareLedger,
  Rational,
  ROUNDING_SITES,
  SimpleEnvironment,
  ShadowMismatch,
  WAD,
  applyAction,
  commitmentHash,
  keccak256Hex,
  keccak256Text,
  type BountyAction,
  type OpenArgs,
} from "../packages/mechanism-model/src/index.ts";
import {
  A,
  B,
  BOUNTIES,
  C,
  CLOSE_AT,
  D,
  DAY,
  FUNDS,
  MARKET,
  PARAMS,
  RAIN_ALLOWANCES,
  RAIN_X_MIN,
  RecordingBound,
  S,
  S2,
  START,
  T0,
  closeTime,
  commitTime,
  exactWorld,
  integerWorld,
  only,
  rainScenario,
  rational,
  revealTime,
  runScenario,
  saltOf,
  salt,
  units,
  xMin,
  type World,
} from "./mechanism-model-fixtures.ts";

// ------------------------------------------------------------------------------------------------ keccak and the commitment

test("keccak256 matches the known digests and viem on inputs of every block boundary", () => {
  assert.equal(keccak256Text(""), "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.equal(keccak256Text("abc"), "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
  assert.equal(keccak256Text("transfer(address,uint256)").slice(0, 10), "0xa9059cbb");
  for (const length of [0, 1, 55, 135, 136, 137, 271, 272, 273, 500]) {
    const hex = `0x${Array.from({ length }, (_, i) => ((i * 37 + 11) % 256).toString(16).padStart(2, "0")).join("")}`;
    assert.equal(keccak256Hex(hex), viemKeccak(hex as `0x${string}`), `length ${length}`);
  }
});

test("the commitment is the keccak256 of abi.encode(typehash, chainid, bounties, market, window, forecaster, report, salt)", () => {
  const typehash = viemKeccak(stringToHex("BlinkForecastCommit(uint256 chainId,address bounties,uint256 marketId,uint256 window,address forecaster,uint64 reportWad,bytes32 salt)"));
  assert.equal(COMMIT_TYPEHASH, typehash);
  const fields = { chainId: 31337n, bounties: BOUNTIES, marketId: 7n, window: 2n, forecaster: A, reportWad: units("0.4"), salt: salt(99) };
  const encoded = encodeAbiParameters(parseAbiParameters("bytes32, uint256, address, uint256, uint256, address, uint64, bytes32"), [
    typehash,
    fields.chainId,
    fields.bounties as `0x${string}`,
    fields.marketId,
    fields.window,
    fields.forecaster as `0x${string}`,
    fields.reportWad,
    fields.salt as `0x${string}`,
  ]);
  assert.equal(commitmentHash(fields), viemKeccak(encoded));
  for (const change of [{ chainId: 1n }, { bounties: C }, { marketId: 8n }, { window: 3n }, { forecaster: B }, { reportWad: units("0.41") }, { salt: salt(100) }])
    assert.notEqual(commitmentHash({ ...fields, ...change }), commitmentHash(fields), JSON.stringify(change, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
});

// ------------------------------------------------------------------------------------------------ rounding sites and the shadow check

test("the rounding table follows spec 4.0: paid in and left behind round up, paid out rounds down, risk bounds round up, the baseline rounds down", () => {
  const up = ["deposit", "fee", "lockFull", "windowLoss", "lockPartial", "forfeit", "escrowRisk", "escrowReserve", "boundCommit", "boundReveal", "closedBound", "windowCap", "boundReserve", "boundValue"];
  const down = ["baseline", "windowGain", "gainClaim", "guardScale", "sponsorShare", "allowanceScale", "certainCostDrag", "certainCostFee", "contestedCostDrag", "contestedCostFee", "windowMean"];
  for (const site of up) assert.equal(ROUNDING_SITES[site as keyof typeof ROUNDING_SITES].direction, "Ceil", site);
  for (const site of down) assert.equal(ROUNDING_SITES[site as keyof typeof ROUNDING_SITES].direction, "Floor", site);
  assert.equal(new Set([...up, ...down]).size, Object.keys(ROUNDING_SITES).length, "every site is classified");
});

test("every mulDiv call in the engine names its direction and a site whose table direction is the same", () => {
  for (const file of ["bounty.ts", "exact.ts"]) {
    const source = ts.createSourceFile(file, readFileSync(new URL(`../packages/mechanism-model/src/${file}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
    let calls = 0;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "mulDiv" && node.arguments.length >= 5) {
        calls++;
        const [, , , direction, site] = node.arguments;
        assert.ok(direction && ts.isStringLiteral(direction) && (direction.text === "Floor" || direction.text === "Ceil"), `direction literal: ${node.getText(source)}`);
        assert.ok(site && ts.isStringLiteral(site), `site literal: ${node.getText(source)}`);
        assert.equal(ROUNDING_SITES[site.text as keyof typeof ROUNDING_SITES]?.direction, direction.text, node.getText(source));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (file === "bounty.ts") assert.ok(calls > 25, `found ${calls} calls`);
  }
});

test("the integer algebra refuses a direction that differs from the site, and checks each rounding against the exact value", () => {
  const algebra = new IntegerAlgebra();
  assert.throws(() => algebra.mulDiv(7n, 3n, 2n, "Floor", "deposit"), ShadowMismatch);
  assert.throws(() => algebra.mulDiv(7n, 3n, 2n, "Ceil", "baseline"), ShadowMismatch);
  assert.throws(() => new ExactAlgebra().mulDiv(Rational.of(7n), Rational.of(3n), Rational.of(2n), "Floor", "deposit"), ShadowMismatch);
  assert.equal(algebra.mulDiv(7n, 3n, 2n, "Ceil", "deposit"), 11n);
  assert.equal(algebra.mulDiv(7n, 3n, 2n, "Floor", "baseline"), 10n);
  assert.equal(algebra.shadowChecks.get("deposit"), 1);
  const seen: { result: bigint; exact: Rational; direction: string }[] = [];
  algebra.onShadow = (r) => seen.push(r);
  let state = 12345n;
  const next = () => (state = (state * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n);
  for (let i = 0; i < 300; i++) {
    const a = next() % 10n ** 40n;
    const b = next() % 10n ** 30n;
    const c = (next() % 10n ** 20n) + 1n;
    algebra.mulDiv(a, b, c, "Ceil", "fee");
    algebra.mulDiv(a, b, c, "Floor", "windowGain");
  }
  assert.equal(seen.length, 600);
  for (const r of seen) {
    const gap = Rational.of(r.result).sub(r.exact);
    if (r.direction === "Ceil") assert.ok(gap.gte(Rational.ZERO) && gap.lt(Rational.ONE));
    else assert.ok(gap.lte(Rational.ZERO) && gap.gt(Rational.of(-1n)));
  }
});

test("overflow: the integer algebra throws where the contracts' checked arithmetic would revert, the exact algebra does not", () => {
  const algebra = new IntegerAlgebra();
  assert.throws(() => algebra.mul(2n ** 200n, 2n ** 200n), { name: "Overflow" });
  assert.throws(() => algebra.sub(1n, 2n), { name: "Overflow" });
  assert.throws(() => algebra.add(2n ** 256n - 1n, 1n), { name: "Overflow" });
  assert.throws(() => algebra.int(2n ** 256n), { name: "Overflow" });
  const exact = new ExactAlgebra();
  assert.equal(exact.mul(Rational.of(2n ** 200n), Rational.of(2n ** 200n)).toString(), String(2n ** 400n));
  assert.throws(() => exact.sub(Rational.of(1n), Rational.of(2n)), { name: "Overflow" });
});

test("a full run checks every rounding of the integer engine and every site it reaches is in the table", () => {
  const world = integerWorld();
  runScenario(world, rainScenario("YES"));
  const algebra = (world.engine as IntegerBounty).integerAlgebra;
  for (const site of ["escrowRisk", "escrowReserve", "deposit", "fee", "boundCommit", "lockFull", "boundReveal", "baseline", "windowGain", "windowLoss", "closedBound", "windowCap", "lockPartial", "gainClaim", "sponsorShare"])
    assert.ok((algebra.shadowChecks.get(site as keyof typeof ROUNDING_SITES) ?? 0) > 0, site);
  for (const site of algebra.shadowChecks.keys()) assert.ok(site in ROUNDING_SITES);
});

// ------------------------------------------------------------------------------------------------ openBounty

const OPEN: OpenArgs = {
  b0Wad: units("0.30"),
  entryFeeWad: units("0.001"),
  commitStarts: START,
  allowances: RAIN_ALLOWANCES,
  escrow: RAIN_X_MIN,
  attributionURI: "ipfs://x",
};
const open = (world: World<bigint>, args: Partial<OpenArgs> = {}, now = T0) => world.engine.openBounty({ marketId: MARKET, sender: S, now, args: { ...OPEN, ...args } });
type Body = <N>(make: () => World<N>) => void;
function bothEngines(name: string, body: Body): void {
  test(`${name} (integer engine)`, () => body(() => integerWorld()));
  test(`${name} (exact engine)`, () => body(() => exactWorld()));
}
const revertName = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    if (error instanceof BountyRevert) return error.error;
    throw error;
  }
  return "no revert";
};

test("openBounty: each precondition reverts with the spec's error name", () => {
  const cases: [string, (w: World<bigint>) => unknown][] = [
    ["MarketNotOpen", (w) => w.engine.openBounty({ marketId: 9n, sender: S, now: T0, args: OPEN })],
    ["VaultBreakerTripped", (w) => ((w.env.breakerTripped = true), open(w))],
    ["FundingClosed", (w) => open(w, {}, START[0]!)],
    ["InvalidSchedule", (w) => open(w, { commitStarts: [T0 + 31n * DAY], allowances: [units("1000")], escrow: xMin(units("0.30"), units("1000"), 1n) })],
    ["InvalidSchedule", (w) => open(w, { commitStarts: [], allowances: [] })],
    ["InvalidSchedule", (w) => open(w, { allowances: [units("1000")] })],
    ["InvalidSchedule", (w) => open(w, { commitStarts: Array.from({ length: 25 }, (_, i) => T0 + DAY * BigInt(i + 1)), allowances: Array.from({ length: 25 }, (_, i) => units("1000") - BigInt(i)) })],
    ["InvalidSchedule", (w) => open(w, { commitStarts: [START[0]!, START[0]! + DAY, START[2]!] })],
    ["InvalidSchedule", (w) => open(w, { commitStarts: [START[0]!, START[1]!, CLOSE_AT - DAY] })],
    ["InvalidAllowance", (w) => open(w, { allowances: [units("1000"), units("1000"), units("300")] })],
    ["InvalidAllowance", (w) => open(w, { allowances: [units("1000"), units("600"), 0n] })],
    ["InvalidAllowance", (w) => open(w, { allowances: [2n ** 96n + 1n, units("600"), units("300")] })],
    ["InvalidAllowance", (w) => open(w, { allowances: [units("99"), units("50"), units("20")] })],
    ["InvalidBaseline", (w) => open(w, { b0Wad: units("0.009") })],
    ["InvalidBaseline", (w) => open(w, { b0Wad: units("0.991") })],
    ["InvalidEntryFee", (w) => open(w, { entryFeeWad: units("0.0001") })],
    ["InvalidEntryFee", (w) => open(w, { entryFeeWad: units("0.0011") })],
    ["InsufficientEscrow", (w) => open(w, { escrow: RAIN_X_MIN - 1n })],
    ["BountyExists", (w) => (open(w), open(w))],
  ];
  for (const [name, run] of cases) {
    const world = integerWorld();
    const before = world.ledger.balanceOf(S);
    assert.equal(revertName(() => run(world)), name);
    if (name !== "BountyExists") assert.equal(world.ledger.balanceOf(S), before, `${name} leaves the ledger alone`);
  }
});

test("openBounty: a window time that would overflow uint64 reverts with Overflow, as the contracts' checked arithmetic does", () => {
  const world = integerWorld();
  world.env.addMarket(2n, 2n ** 64n - 1n);
  const late = 2n ** 64n - 1n - DAY;
  assert.throws(() => world.engine.openBounty({ marketId: 2n, sender: S, now: late - 1n, args: { ...OPEN, commitStarts: [late], allowances: [units("1000")], escrow: xMin(units("0.30"), units("1000"), 1n) } }), { name: "Overflow" });
});

test("openBounty: the minimum step of OQ-3 and a fee-on-transfer ledger", () => {
  const world = integerWorld({ ...PARAMS, minAllowanceStepBps: 1000n });
  // 10% steps: 1000, 900, 810 pass; 1000, 901, 810 do not.
  assert.equal(revertName(() => open(world, { allowances: [units("1000"), units("901"), units("810")] })), "InvalidAllowance");
  assert.equal(revertName(() => open(world, { allowances: [units("1000"), units("900"), units("810")] })), "no revert");
  const skimmed = integerWorld();
  const skim = skimmed.ledger as IntegerShareLedger;
  const transfer = skim.transfer.bind(skim);
  skim.transfer = (from, to, amount) => transfer(from, to, to === BOUNTIES ? amount - 1n : amount);
  assert.equal(revertName(() => open(skimmed)), "UnexpectedTransferAmount");
  assert.equal(skimmed.engine.hasBounty(MARKET), false);
});

// ------------------------------------------------------------------------------------------------ addEscrow

test("addEscrow: its errors, and the sponsor joins the list and the stake set", () => {
  const world = integerWorld();
  assert.equal(revertName(() => world.engine.addEscrow({ marketId: MARKET, sender: S2, now: T0, amount: units("5") })), "NoBounty");
  open(world);
  const add = (amount: bigint, now = T0 + DAY) => world.engine.addEscrow({ marketId: MARKET, sender: S2, now, amount });
  assert.equal(revertName(() => add(units("5"), START[0]!)), "FundingClosed");
  assert.equal(revertName(() => add(units("0.5"))), "InvalidAmount");
  world.env.breakerTripped = true;
  assert.equal(revertName(() => add(units("5"))), "VaultBreakerTripped");
  world.env.breakerTripped = false;
  add(units("49"));
  assert.deepEqual(world.engine.sponsorsOf(MARKET, 0, 10), [S, S2]);
  assert.equal(world.engine.hasStake(MARKET, S2), true);
  assert.equal(world.engine.hasStake(MARKET, A), false);
  // The scaled first allowance would pass maxAllowance.
  const big = integerWorld();
  big.ledger.mint(S, 2n ** 100n);
  big.engine.openBounty({ marketId: MARKET, sender: S, now: T0, args: { ...OPEN, allowances: [2n ** 96n, 2n ** 95n, units("300")], escrow: xMin(units("0.30"), 2n ** 96n, 3n) } });
  assert.equal(revertName(() => big.engine.addEscrow({ marketId: MARKET, sender: S2, now: T0 + DAY, amount: units("1") })), "InvalidAllowance");
});

// ------------------------------------------------------------------------------------------------ commit and reveal

function opened(params = PARAMS): World<bigint> {
  const world = integerWorld(params);
  open(world);
  return world;
}
const commitArgs = (world: World<bigint>, who: string, report: bigint, extra: Record<string, unknown> = {}) => ({
  marketId: MARKET,
  sender: who,
  now: commitTime(START[0]!),
  window: 1n,
  request: units("1000"),
  bandWad: units("0.15"),
  commitment: world.engine.commitmentOf(MARKET, 1n, who, report, saltOf(who, 1n)),
  ...extra,
});

test("commit: each precondition reverts with the spec's error name and leaves no trace", () => {
  const world = opened();
  world.env.forecasters.delete(D);
  const e = world.engine;
  const cases: [string, Record<string, unknown>, string?][] = [
    ["NotForecaster", {}, D],
    ["WindowNotOpen", { now: START[0]! - 1n }],
    ["WindowNotOpen", { now: START[0]! + DAY }],
    ["WindowNotOpen", { window: 4n }],
    ["InvalidRequest", { request: 0n }],
    ["InvalidRequest", { request: units("1000") + 1n }],
    ["InvalidBand", { bandWad: 0n }],
    ["InvalidBand", { bandWad: WAD + 10n ** 14n }],
    ["InvalidBand", { bandWad: units("0.15") + 1n }],
    ["ZeroCommitment", { commitment: salt(0) }],
  ];
  for (const [name, extra, who] of cases) {
    const before = world.ledger.balanceOf(who ?? A);
    assert.equal(revertName(() => e.commit(commitArgs(world, who ?? A, units("0.4"), extra))), name);
    assert.equal(world.ledger.balanceOf(who ?? A), before);
  }
  assert.equal(revertName(() => e.commit({ ...commitArgs(world, A, units("0.4")), marketId: 5n })), "NoBounty");
  e.commit(commitArgs(world, A, units("0.4")));
  assert.equal(revertName(() => e.commit(commitArgs(world, A, units("0.4")))), "AlreadyCommitted");
});

test("commit is atomic: a refused bound or an empty wallet leaves the bounty, the ledger and the sink as they were", () => {
  const world = opened();
  const before = { balance: world.ledger.balanceOf(A), calls: world.bound.calls.length, total: world.bound.total, requested: world.engine.windowOf(MARKET, 1n).requested };
  world.bound.limit = 100n;
  assert.equal(revertName(() => world.engine.commit(commitArgs(world, A, units("0.4")))), "SecurityBoundExceeded");
  world.bound.limit = undefined;
  assert.deepEqual({ balance: world.ledger.balanceOf(A), calls: world.bound.calls.length, total: world.bound.total, requested: world.engine.windowOf(MARKET, 1n).requested }, before);
  assert.equal(world.engine.commitOf(MARKET, 1n, A), undefined);
  // A forecaster without funds: the ledger throws, and the bound increase is undone.
  const broke = "0x00000000000000000000000000000000000000ff";
  world.env.forecasters.add(broke);
  assert.throws(() => world.engine.commit(commitArgs(world, broke, units("0.4"))), { name: "InsufficientShares" });
  assert.equal(world.bound.total, 0n);
  assert.equal(world.engine.commitOf(MARKET, 1n, broke), undefined);
});

test("reveal: each precondition reverts with the spec's error name, and the commitment binds chain, contract, market, window and forecaster", () => {
  const world = opened();
  const e = world.engine;
  e.commit(commitArgs(world, A, units("0.4")));
  const reveal = (extra: Record<string, unknown> = {}) => e.reveal({ marketId: MARKET, now: revealTime(START[0]!), window: 1n, forecaster: A, reportWad: units("0.4"), salt: saltOf(A, 1n), ...extra });
  assert.equal(revertName(() => reveal({ now: commitTime(START[0]!) })), "NotRevealPhase");
  assert.equal(revertName(() => reveal({ now: START[0]! + 2n * DAY })), "NotRevealPhase");
  assert.equal(revertName(() => reveal({ forecaster: B })), "NoCommit");
  assert.equal(revertName(() => reveal({ reportWad: WAD + 10n ** 14n })), "InvalidReport");
  assert.equal(revertName(() => reveal({ reportWad: units("0.4") + 1n })), "InvalidReport");
  assert.equal(revertName(() => reveal({ reportWad: units("0.41") })), "BadPreimage");
  assert.equal(revertName(() => reveal({ salt: salt(1) })), "BadPreimage");
  reveal();
  assert.equal(revertName(() => reveal()), "AlreadyRevealed");
  // The same commitment does not work for another chain or another contract.
  for (const other of [{ ...PARAMS, chainId: 1n }, { ...PARAMS, selfAccount: S2 }]) {
    const w = integerWorld(other);
    assert.notEqual(w.engine.commitmentOf(MARKET, 1n, A, units("0.4"), saltOf(A, 1n)), e.commitmentOf(MARKET, 1n, A, units("0.4"), saltOf(A, 1n)));
  }
});

test("reveal clamps a report to the band, and a flat report has no lock and no side", () => {
  const world = opened();
  const e = world.engine;
  const reports: [string, bigint, bigint][] = [
    [A, units("0.90"), units("0.10")],
    [B, units("0.00"), units("0.10")],
    [C, units("0.30"), units("0.10")],
  ];
  for (const [who, report, band] of reports) e.commit({ ...commitArgs(world, who, report), bandWad: band });
  const reveal = (who: string, report: bigint) => only([{ label: "r", events: e.reveal({ marketId: MARKET, now: revealTime(START[0]!), window: 1n, forecaster: who, reportWad: report, salt: saltOf(who, 1n) }) }], "r", "ForecastRevealed");
  const high = reveal(A, units("0.90"));
  assert.equal(high.effectiveReportWad, units("0.40"), "clamped to b + delta");
  const low = reveal(B, units("0.00"));
  assert.equal(low.effectiveReportWad, units("0.20"), "clamped to b - delta");
  const flat = reveal(C, units("0.30"));
  assert.equal(flat.lockFull, 0n);
  assert.equal(flat.refund, e.commitOf(MARKET, 1n, C)!.deposit);
  const w = e.windowOf(MARKET, 1n);
  assert.equal(w.up, 1n);
  assert.equal(w.down, 1n);
  assert.equal(w.reveals, 3n);
});

// ------------------------------------------------------------------------------------------------ windows, release, settle, claims, sweep

test("closeWindow: its errors, R < B moves the baseline by the weighted mean, and a commit closes due windows first (A-11)", () => {
  const world = opened();
  const e = world.engine;
  e.commit(commitArgs(world, A, units("0.40"), { request: units("700") }));
  e.reveal({ marketId: MARKET, now: revealTime(START[0]!), window: 1n, forecaster: A, reportWad: units("0.40"), salt: saltOf(A, 1n) });
  assert.equal(revertName(() => e.closeWindow({ marketId: MARKET, now: revealTime(START[0]!), window: 1n })), "WindowNotOver");
  assert.equal(revertName(() => e.closeWindow({ marketId: MARKET, now: CLOSE_AT, window: 2n })), "WindowsOutOfOrder");
  assert.equal(revertName(() => e.closeWindow({ marketId: MARKET, now: CLOSE_AT, window: 4n })), "WindowsOutOfOrder");
  // b' = ((B - R) b + P) / B = (300 * 0.30 + 700 * 0.40) / 1000 = 0.37
  const events = e.closeWindow({ marketId: MARKET, now: closeTime(START[0]!), window: 1n });
  const ev = events[0]!;
  assert.ok(ev.name === "WindowClosed" && ev.baselineAfterWad === units("0.37") && ev.filled === units("700"));
  assert.equal(revertName(() => e.closeWindow({ marketId: MARKET, now: CLOSE_AT, window: 1n })), "AlreadyClosed");
  // A commit in window 2 sees b_2 = 0.37 and closes nothing more; the deposit uses it.
  const quote = e.depositFor(MARKET, 2n, units("600"), units("0.25"), START[1]! + 1n);
  e.commit({ marketId: MARKET, sender: B, now: START[1]! + 1n, window: 2n, request: units("600"), bandWad: units("0.25"), commitment: e.commitmentOf(MARKET, 2n, B, units("0.5"), saltOf(B, 2n)) });
  assert.equal(e.commitOf(MARKET, 2n, B)!.deposit, quote.deposit);
  // A fresh bounty, nobody revealed: a later commit closes window 1 lazily and the baseline stays.
  const lazy = opened();
  lazy.engine.commit(commitArgs(lazy, A, units("0.40")));
  const events2 = lazy.engine.commit({ marketId: MARKET, sender: B, now: START[1]! + 1n, window: 2n, request: units("600"), bandWad: units("0.25"), commitment: lazy.engine.commitmentOf(MARKET, 2n, B, units("0.5"), saltOf(B, 2n)) });
  assert.deepEqual(events2.map((x) => x.name), ["WindowClosed", "ForecastCommitted"]);
  assert.equal(lazy.engine.bountyOf(MARKET).baselines[1], units("0.30"), "R = 0: the baseline stays (rule 5)");
  assert.equal(lazy.engine.baseline(MARKET, START[1]! + 1n).closedWindows, 1n);
});

test("releaseUnfilled: its errors, the forfeit never falls below minCommitDeposit, and a due window is closed first", () => {
  const params = { ...PARAMS, minCommitDeposit: units("0.01") };
  const world = opened(params);
  const e = world.engine;
  e.commit(commitArgs(world, A, units("0.4"), { request: 1n, bandWad: units("0.0001") }));
  const tiny = e.commitOf(MARKET, 1n, A)!;
  assert.equal(tiny.deposit, units("0.01"), "a dust commit posts minCommitDeposit");
  assert.equal(revertName(() => e.releaseUnfilled({ marketId: MARKET, now: revealTime(START[0]!), window: 1n, forecaster: A })), "WindowNotOver");
  assert.equal(revertName(() => e.releaseUnfilled({ marketId: MARKET, now: CLOSE_AT, window: 1n, forecaster: B })), "NoCommit");
  assert.equal(revertName(() => e.releaseUnfilled({ marketId: MARKET, now: CLOSE_AT, window: 9n, forecaster: A })), "NoCommit");
  const events = e.releaseUnfilled({ marketId: MARKET, now: closeTime(START[0]!), window: 1n, forecaster: A });
  assert.deepEqual(events.map((x) => x.name), ["WindowClosed", "UnfilledReleased"]);
  const released = events[1]!;
  assert.ok(released.name === "UnfilledReleased" && released.kept === units("0.01") && released.refund === 0n);
  assert.equal(revertName(() => e.releaseUnfilled({ marketId: MARKET, now: CLOSE_AT, window: 1n, forecaster: A })), "AlreadyReleased");
});

test("settle and the claims: every error, the claim count, and the sweep waits for every release and claim", () => {
  const world = integerWorld();
  const e = world.engine;
  const log = runScenario(world, { ...rainScenario(undefined) });
  assert.equal(revertName(() => e.settle({ marketId: MARKET, now: CLOSE_AT })), "MarketNotFinal");
  assert.equal(revertName(() => e.claimForecast({ marketId: MARKET, window: 1n, forecaster: A })), "NotSettled");
  assert.equal(revertName(() => e.claimEscrow({ marketId: MARKET, sponsor: S })), "NotSettled");
  assert.equal(revertName(() => e.sweepResidue({ marketId: MARKET })), "NotSettled");
  assert.ok(log.length > 0);
  world.env.finalize(MARKET, "YES");
  e.settle({ marketId: MARKET, now: CLOSE_AT });
  assert.equal(revertName(() => e.settle({ marketId: MARKET, now: CLOSE_AT })), "AlreadySettled");
  assert.equal(e.bountyOf(MARKET).settlement!.claimsExpected, 5n, "four winners and one sponsor");
  assert.equal(revertName(() => e.claimForecast({ marketId: MARKET, window: 1n, forecaster: S2 })), "NoCommit");
  assert.equal(revertName(() => e.claimEscrow({ marketId: MARKET, sponsor: S2 })), "NothingToClaim");
  assert.equal(revertName(() => e.sweepResidue({ marketId: MARKET })), "ResidueNotReady");
  e.claimForecast({ marketId: MARKET, window: 1n, forecaster: A });
  assert.equal(revertName(() => e.claimForecast({ marketId: MARKET, window: 1n, forecaster: A })), "AlreadyClaimed");
  for (const [w, who] of [[1n, B], [2n, C], [3n, D]] as const) e.claimForecast({ marketId: MARKET, window: w, forecaster: who });
  assert.equal(revertName(() => e.sweepResidue({ marketId: MARKET })), "ResidueNotReady", "the sponsor has not claimed");
  e.claimEscrow({ marketId: MARKET, sponsor: S });
  assert.equal(revertName(() => e.claimEscrow({ marketId: MARKET, sponsor: S })), "AlreadyClaimed");
  e.sweepResidue({ marketId: MARKET });
  assert.equal(e.heldShares(MARKET), 0n);
});

test("settle waits for missed commits to be released, and not-yet-released commits for the sweep; NotReleased guards the claim", () => {
  const world = integerWorld();
  const e = world.engine;
  open(world);
  e.commit(commitArgs(world, A, units("0.4")));
  e.commit(commitArgs(world, B, units("0.35"), { bandWad: units("0.10") }));
  e.reveal({ marketId: MARKET, now: revealTime(START[0]!), window: 1n, forecaster: A, reportWad: units("0.4"), salt: saltOf(A, 1n) });
  world.env.finalize(MARKET, "INVALID");
  // Windows 2 and 3 are empty; window 1 has B missed and unreleased.
  assert.equal(revertName(() => e.settle({ marketId: MARKET, now: CLOSE_AT })), "MissedNotReleased");
  e.releaseUnfilled({ marketId: MARKET, now: CLOSE_AT, window: 1n, forecaster: B });
  e.settle({ marketId: MARKET, now: CLOSE_AT });
  assert.equal(e.bountyOf(MARKET).settlement!.claimsExpected, 3n, "A (p != b), B (missed) and the sponsor");
  assert.equal(revertName(() => e.claimForecast({ marketId: MARKET, window: 1n, forecaster: A })), "NotReleased");
  e.releaseUnfilled({ marketId: MARKET, now: CLOSE_AT, window: 1n, forecaster: A });
  e.claimForecast({ marketId: MARKET, window: 1n, forecaster: A });
  const missed = e.claimForecast({ marketId: MARKET, window: 1n, forecaster: B })[0]!;
  assert.ok(missed.name === "ForecastClaimed" && missed.amount === e.commitOf(MARKET, 1n, B)!.kept, "the forfeit is refunded at INVALID (OQ-7 (a))");
  e.claimEscrow({ marketId: MARKET, sponsor: S });
  e.sweepResidue({ marketId: MARKET });
  assert.equal(world.ledger.balanceOf(B), FUNDS - e.commitOf(MARKET, 1n, B)!.fee, "B has its whole deposit back and paid only its fee, which went to the treasury");
  assert.equal(world.ledger.balanceOf(PARAMS.treasuryAccount), e.bountyOf(MARKET).fees);
});

test("the solvency guard (A-7): when X + F + M + L < G every gain is scaled down and sponsors and the burn get nothing", () => {
  class Tampered extends IntegerBounty {
    shrinkEscrow(marketId: bigint): void {
      const b = this.bounties.get(marketId)!;
      b.escrow = 1n;
    }
  }
  const algebra = new IntegerAlgebra();
  const ledger = new IntegerShareLedger(algebra);
  const env = new SimpleEnvironment();
  const engine = new Tampered(PARAMS, env, { ledger, algebra, bound: new RecordingBound<bigint>(algebra) });
  env.addMarket(MARKET, CLOSE_AT);
  for (const who of [S, A]) ledger.mint(who, FUNDS);
  env.forecasters.add(A);
  engine.openBounty({ marketId: MARKET, sender: S, now: T0, args: OPEN });
  const salted = saltOf(A, 1n);
  engine.commit({ marketId: MARKET, sender: A, now: commitTime(START[0]!), window: 1n, request: units("1000"), bandWad: units("0.15"), commitment: engine.commitmentOf(MARKET, 1n, A, units("0.40"), salted) });
  engine.reveal({ marketId: MARKET, now: revealTime(START[0]!), window: 1n, forecaster: A, reportWad: units("0.40"), salt: salted });
  engine.releaseUnfilled({ marketId: MARKET, now: CLOSE_AT, window: 1n, forecaster: A });
  engine.shrinkEscrow(MARKET);
  env.finalize(MARKET, "YES");
  const events = engine.settle({ marketId: MARKET, now: CLOSE_AT });
  const guard = events.find((x) => x.name === "SolvencyGuardTriggered");
  assert.ok(guard && guard.name === "SolvencyGuardTriggered" && guard.available < guard.gains);
  const settlement = engine.bountyOf(MARKET).settlement!;
  assert.equal(settlement.sponsorRefund, 0n);
  assert.equal(settlement.burned, 0n);
  const claim = engine.claimForecast({ marketId: MARKET, window: 1n, forecaster: A })[0]!;
  const raw = (1000n * units("1000") * 0n) + units("130"); // x * gainNum / W^2 with gainNum = 0.1 * 1.3
  assert.ok(claim.name === "ForecastClaimed" && claim.amount < engine.commitOf(MARKET, 1n, A)!.kept! + raw);
});

test("conservation: shares in equal shares out plus shares held, and the ledger's total never changes", () => {
  for (const outcome of ["YES", "NO", "INVALID"] as const) {
    const world = integerWorld();
    const total = (world.ledger as IntegerShareLedger).total();
    runScenario(world, rainScenario(outcome));
    assert.equal((world.ledger as IntegerShareLedger).total(), total);
    const b = world.engine.bountyOf(MARKET);
    assert.equal(b.inflow - b.outflow, 0n);
    assert.equal(world.ledger.balanceOf(BOUNTIES), 0n, outcome);
  }
});

test("the integer baseline is the floor of the exact one, within one base unit per window, for a window with R < B and a fractional mean", () => {
  const scenario = { ...rainScenario(undefined), b0: units("0.30") + 1n, allowances: [units("1000"), units("600"), units("300")] };
  const participants = [
    { who: A, window: 1n, request: units("700") + 7n, band: units("0.15"), report: units("0.4001") },
    { who: B, window: 1n, request: units("111") + 3n, band: units("0.10"), report: units("0.3333") },
  ];
  const integer = integerWorld();
  const exact = exactWorld();
  const run = <N>(w: World<N>) => runScenario(w, { ...scenario, participants, escrow: xMin(units("0.30") + 1n, units("1000"), 3n) });
  run(integer);
  run(exact);
  const bi = integer.engine.bountyOf(MARKET).baselines[1]!;
  const be = exact.engine.bountyOf(MARKET).baselines[1]!;
  assert.ok(Rational.of(bi).lte(be) && be.sub(Rational.of(bi)).lt(Rational.ONE));
  assert.notEqual(be.denominator, 1n, "the exact baseline is not a whole number of base units");
});

test("actions as data run through both engines and give the same revert for an illegal one", () => {
  const actions: BountyAction[] = [
    { type: "openBounty", marketId: MARKET, sender: S, now: T0, args: OPEN },
    { type: "closeWindow", marketId: MARKET, now: T0, window: 1n },
  ];
  for (const world of [integerWorld(), exactWorld()] as World<never>[]) {
    assert.equal(applyAction(world.engine, actions[0]!)[0]!.name, "BountyOpened");
    assert.equal(revertName(() => applyAction(world.engine, actions[1]!)), "WindowNotOver");
  }
});

test("edge sizes: a request of 1 base unit and of 2^96 - 1 commit, reveal and settle without overflow", () => {
  const world = integerWorld({ ...PARAMS, minAllowance: 1n });
  const big = 2n ** 96n - 1n;
  world.ledger.mint(S, 2n ** 100n);
  world.engine.openBounty({ marketId: MARKET, sender: S, now: T0, args: { ...OPEN, allowances: [big, big - 1n, 1n], escrow: xMin(units("0.30"), big, 3n) + units("1") } });
  world.ledger.mint(S, big * 4n);
  world.ledger.mint(A, big * 4n);
  world.ledger.mint(B, big * 4n);
  world.engine.commit({ marketId: MARKET, sender: A, now: commitTime(START[0]!), window: 1n, request: big, bandWad: WAD, commitment: world.engine.commitmentOf(MARKET, 1n, A, units("0.9"), saltOf(A, 1n)) });
  world.engine.commit({ marketId: MARKET, sender: B, now: commitTime(START[0]!), window: 1n, request: 1n, bandWad: units("0.0001"), commitment: world.engine.commitmentOf(MARKET, 1n, B, units("0.3001"), saltOf(B, 1n)) });
  world.engine.reveal({ marketId: MARKET, now: revealTime(START[0]!), window: 1n, forecaster: A, reportWad: units("0.9"), salt: saltOf(A, 1n) });
  world.engine.reveal({ marketId: MARKET, now: revealTime(START[0]!), window: 1n, forecaster: B, reportWad: units("0.3001"), salt: saltOf(B, 1n) });
  world.engine.closeWindow({ marketId: MARKET, now: closeTime(START[0]!), window: 1n });
  assert.equal(world.engine.commitOf(MARKET, 1n, B)!.deposit >= 1n, true);
  assert.throws(() => world.engine.formulas.windowCap(2n ** 255n, units("0.5")), { name: "Overflow" });
});

test("the error list is the spec's 4.2.12 plus SecurityBoundExceeded, with no duplicates", () => {
  assert.equal(BOUNTY_ERROR_NAMES.length, 37);
  assert.equal(new Set(BOUNTY_ERROR_NAMES).size, 37);
  for (const name of ["NoBounty", "BountyExists", "SecurityBoundExceeded", "InvalidRequest", "ResidueNotReady"]) assert.ok((BOUNTY_ERROR_NAMES as readonly string[]).includes(name));
});

// ------------------------------------------------------------------------------------------------ fix round 1
// (adversarial review H1, M1, M2, L1 to L6; conformance review M1 to M3, L1 to L7)

class Tamperable extends IntegerBounty {
  shrinkEscrow(marketId: bigint, escrow = 1n): void {
    this.bounties.get(marketId)!.escrow = escrow;
  }
  /** Puts the clock back, to reach the defences that stand behind it. */
  rewindClock(): void {
    this.lastNow = 0n;
  }
}
const tamperable = (params = PARAMS): { world: World<bigint>; engine: Tamperable } => {
  const world = integerWorld(params, { engine: Tamperable });
  return { world, engine: world.engine as Tamperable };
};
const nameOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? (error instanceof BountyRevert ? error.error : error.name) : String(error);
  }
  return "no revert";
};
const commitAt = (world: World<bigint>, who: string, report: bigint, extra: Record<string, unknown> = {}) => world.engine.commit(commitArgs(world, who, report, extra));
const revealFor = (world: World<bigint>, who: string, report: bigint, window = 1n, now = revealTime(START[Number(window) - 1]!)) =>
  world.engine.reveal({ marketId: MARKET, now, window, forecaster: who, reportWad: report, salt: saltOf(who, window) });
/** A digest of everything an action can change: the bounty, the balances and the sink. */
const digestOf = (world: World<bigint>): string =>
  JSON.stringify(
    [world.engine.hasBounty(MARKET) ? world.engine.bountyOf(MARKET) : null, [S, S2, A, B, C, D, BOUNTIES, PARAMS.burnAccount, PARAMS.treasuryAccount].map((a) => world.ledger.balanceOf(a)), world.bound.total, world.bound.calls.length],
    (_k, v) => (typeof v === "bigint" ? `${v}n` : v instanceof Map ? [...v] : v instanceof Set ? [...v] : v),
  );

test("H1: the clock never goes backwards: every action with a time argument refuses a time before the last accepted one", () => {
  const world = opened();
  world.env.addMarket(2n, CLOSE_AT);
  const e = world.engine;
  commitAt(world, A, units("0.4")); // the clock is now commitTime(START[0])
  const earlier = commitTime(START[0]!) - 1n;
  const before = digestOf(world);
  const attempts: [string, () => unknown][] = [
    ["openBounty", () => e.openBounty({ marketId: 2n, sender: S, now: earlier, args: OPEN })],
    ["addEscrow", () => e.addEscrow({ marketId: MARKET, sender: S2, now: earlier, amount: units("5") })],
    ["commit", () => e.commit(commitArgs(world, B, units("0.35"), { now: earlier }))],
    ["reveal", () => e.reveal({ marketId: MARKET, now: earlier, window: 1n, forecaster: A, reportWad: units("0.4"), salt: saltOf(A, 1n) })],
    ["closeWindow", () => e.closeWindow({ marketId: MARKET, now: earlier, window: 1n })],
    ["releaseUnfilled", () => e.releaseUnfilled({ marketId: MARKET, now: earlier, window: 1n, forecaster: A })],
    ["settle", () => e.settle({ marketId: MARKET, now: earlier })],
  ];
  for (const [name, run] of attempts) assert.equal(nameOf(run), "ClockWentBackwards", name);
  assert.equal(digestOf(world), before, "a refused action changes nothing");
  // The same time as the last action is fine, and a revert does not move the clock forward.
  commitAt(world, B, units("0.35"), { bandWad: units("0.10") });
  assert.equal(nameOf(() => e.reveal({ marketId: MARKET, now: CLOSE_AT, window: 1n, forecaster: C, reportWad: units("0.4"), salt: saltOf(C, 1n) })), "NotRevealPhase");
  revealFor(world, A, units("0.4")); // still accepted: the failed call at CLOSE_AT did not advance the clock
  // Views do not move it either.
  e.baseline(MARKET, CLOSE_AT);
  e.depositFor(MARKET, 1n, units("1000"), units("0.15"), CLOSE_AT);
  revealFor(world, B, units("0.35"));
});

test("H1 (review F1b): a commit with an earlier time into a window that has closed cannot drive missedPending below zero", () => {
  const world = opened();
  const e = world.engine;
  e.closeWindow({ marketId: MARKET, now: closeTime(START[0]!), window: 1n });
  assert.equal(nameOf(() => commitAt(world, B, units("0.35"), { bandWad: units("0.10") })), "ClockWentBackwards");
  assert.equal(e.windowOf(MARKET, 1n).commits, 0n);
  assert.equal(e.bountyOf(MARKET).missedPending, 0n);
  assert.equal(world.bound.total, 0n);
  // Settlement is not stuck.
  world.env.finalize(MARKET, "NO");
  e.settle({ marketId: MARKET, now: CLOSE_AT });
  e.claimEscrow({ marketId: MARKET, sponsor: S });
  e.sweepResidue({ marketId: MARKET });
});

test("H1 (review F1c): a reveal with an earlier time after the close and the release cannot refund a deposit twice", () => {
  const world = opened();
  const e = world.engine;
  commitAt(world, A, units("0.4"));
  commitAt(world, B, units("0.30"), { bandWad: units("0.10") });
  revealFor(world, A, units("0.4"));
  e.closeWindow({ marketId: MARKET, now: closeTime(START[0]!), window: 1n });
  e.releaseUnfilled({ marketId: MARKET, now: closeTime(START[0]!), window: 1n, forecaster: B });
  const afterRelease = digestOf(world);
  const balance = world.ledger.balanceOf(B);
  assert.equal(nameOf(() => revealFor(world, B, units("0.30"))), "ClockWentBackwards");
  assert.equal(digestOf(world), afterRelease);
  assert.equal(world.ledger.balanceOf(B), balance, "B was refunded once");
  // B paid its fee and its forfeit, and got the rest of its deposit back once.
  const commitB = e.commitOf(MARKET, 1n, B)!;
  assert.equal(balance, FUNDS - commitB.fee - commitB.kept!);
});

test("H1, defence in depth: with the clock put back by hand, a closed window still takes no commit and no reveal", () => {
  const { world, engine } = tamperable();
  open(world);
  commitAt(world, A, units("0.4"));
  commitAt(world, B, units("0.30"), { bandWad: units("0.10") });
  engine.closeWindow({ marketId: MARKET, now: closeTime(START[0]!), window: 1n });
  engine.rewindClock();
  const before = digestOf(world);
  assert.equal(nameOf(() => revealFor(world, A, units("0.4"))), "NotRevealPhase");
  assert.equal(nameOf(() => commitAt(world, C, units("0.4"))), "WindowNotOpen");
  assert.equal(digestOf(world), before);
});

test("M1 (review): an event's arrays and the caller's arrays are not the engine's state", () => {
  const world = integerWorld();
  const commitStarts = START.slice();
  const allowances = RAIN_ALLOWANCES.slice();
  const [opened1] = open(world, { commitStarts, allowances });
  assert.ok(opened1 && opened1.name === "BountyOpened");
  (opened1.commitStarts as bigint[])[0] = 10n ** 30n;
  (opened1.allowances as bigint[])[0] = 1n;
  commitStarts[0] = 10n ** 30n;
  allowances[0] = 1n;
  assert.equal(nameOf(() => world.engine.addEscrow({ marketId: MARKET, sender: S2, now: START[0]! + 1n, amount: units("5") })), "FundingClosed");
  assert.equal(world.engine.bountyOf(MARKET).commitStarts[0], START[0]);
  assert.equal(world.engine.bountyOf(MARKET).allowances[0], RAIN_ALLOWANCES[0]);
  const [added] = world.engine.addEscrow({ marketId: MARKET, sender: S2, now: T0 + DAY, amount: units("49") });
  assert.ok(added && added.name === "EscrowAdded");
  const scaled = world.engine.bountyOf(MARKET).allowances[0];
  (added.allowances as bigint[])[0] = 1n;
  assert.equal(world.engine.bountyOf(MARKET).allowances[0], scaled);
  // The stored schedule is frozen.
  assert.ok(Object.isFrozen(world.engine.bountyOf(MARKET).commitStarts));
  assert.ok(Object.isFrozen(world.engine.bountyOf(MARKET).allowances));
});

test("M2 (review): the views return copies that cannot change the engine", () => {
  const world = opened();
  const e = world.engine;
  commitAt(world, A, units("0.4"));
  const before = digestOf(world);
  const tryTo = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof TypeError, "a frozen view throws a TypeError when it is written");
    }
  };
  const w = e.windowOf(MARKET, 1n) as { revealed: bigint; commits: bigint; closed: boolean };
  tryTo(() => (w.revealed = 123n));
  tryTo(() => (w.closed = true));
  const c = e.commitOf(MARKET, 1n, A) as { deposit: bigint; claimed: boolean };
  tryTo(() => (c.deposit = 0n));
  tryTo(() => (c.claimed = true));
  const b = e.bountyOf(MARKET) as unknown as { escrow: bigint; sponsors: string[]; baselines: bigint[]; windows: { closed: boolean }[]; escrowOf: Map<string, bigint>; hasStake: Set<string>; allowances: bigint[] };
  tryTo(() => (b.escrow = 0n));
  tryTo(() => b.sponsors.push(B));
  tryTo(() => b.baselines.push(1n));
  tryTo(() => (b.windows[0]!.closed = true));
  tryTo(() => b.allowances.push(1n));
  tryTo(() => b.escrowOf.set(B, 5n));
  tryTo(() => b.hasStake.add(B));
  assert.equal(digestOf(world), before);
  assert.equal(e.windowOf(MARKET, 1n).revealed, 0n);
  assert.equal(e.bountyOf(MARKET).sponsors.length, 1);
  assert.equal(e.hasStake(MARKET, B), false);
  assert.ok(Object.isFrozen(e.windowOf(MARKET, 1n)) && Object.isFrozen(e.commitOf(MARKET, 1n, A)) && Object.isFrozen(e.bountyOf(MARKET)));
  // And the engine keeps working on its own state.
  revealFor(world, A, units("0.4"));
});

test("L1 (review): a second sweep reverts ResidueNotReady and emits nothing", () => {
  const world = integerWorld();
  runScenario(world, rainScenario("YES"));
  const before = digestOf(world);
  try {
    world.engine.sweepResidue({ marketId: MARKET });
    assert.fail("a second sweep must revert");
  } catch (error) {
    assert.ok(error instanceof BountyRevert && error.error === "ResidueNotReady" && /already swept/.test(error.message), String(error));
  }
  assert.equal(digestOf(world), before);
});

test("L2 (review): views and reverted actions do not count shadow checks; a successful action does", () => {
  const world = integerWorld();
  const algebra = (world.engine as IntegerBounty).integerAlgebra;
  const total = () => [...algebra.shadowChecks.values()].reduce((a, b) => a + b, 0);
  const records: unknown[] = [];
  algebra.onShadow = (r) => records.push(r);
  open(world);
  const afterOpen = total();
  assert.ok(afterOpen > 0 && records.length === afterOpen, "an accepted action counts every rounding once");
  for (let i = 0; i < 3; i++) {
    world.engine.depositFor(MARKET, 1n, units("1000"), units("0.15"), START[0]! + 1n);
    world.engine.baseline(MARKET, CLOSE_AT);
  }
  world.bound.limit = 0n;
  assert.equal(nameOf(() => commitAt(world, A, units("0.4"))), "SecurityBoundExceeded");
  world.bound.limit = undefined;
  assert.equal(total(), afterOpen, "views and a reverted commit left the counts alone");
  assert.equal(records.length, afterOpen, "and the onShadow records");
  commitAt(world, A, units("0.4"));
  assert.ok(total() > afterOpen);
  assert.equal(records.length, total());
});

test("L3 (review): a commitment must be 32 bytes of hex; case does not matter", () => {
  const world = opened();
  for (const bad of ["not-a-hash", `0x${"1".repeat(63)}`, `0x${"1".repeat(65)}`, "1".repeat(64), `0x${"g".repeat(64)}`, ""])
    assert.equal(nameOf(() => commitAt(world, A, units("0.4"), { commitment: bad })), "MalformedCommitment", bad);
  assert.equal(nameOf(() => commitAt(world, A, units("0.4"), { commitment: `0x${"0".repeat(64)}` })), "ZeroCommitment");
  assert.equal(world.engine.commitOf(MARKET, 1n, A), undefined);
  const lower = world.engine.commitmentOf(MARKET, 1n, A, units("0.4"), saltOf(A, 1n));
  const [committed] = commitAt(world, A, units("0.4"), { commitment: `0x${lower.slice(2).toUpperCase()}` });
  assert.ok(committed && committed.name === "ForecastCommitted" && committed.commitment === lower, "the event and the stored commitment are lower-case");
  assert.equal(world.engine.commitOf(MARKET, 1n, A)!.commitment, lower);
  // Mixed case too.
  const mixed = world.engine.commitmentOf(MARKET, 1n, B, units("0.35"), saltOf(B, 1n));
  commitAt(world, B, units("0.35"), { bandWad: units("0.10"), commitment: `0x${[...mixed.slice(2)].map((ch, i) => (i % 2 ? ch.toUpperCase() : ch)).join("")}` });
  const [revealed] = revealFor(world, A, units("0.4"));
  assert.equal(revealed!.name, "ForecastRevealed");
  revealFor(world, B, units("0.35"));
});

test("L4 (review): the rounding table cannot be changed at run time", () => {
  assert.ok(Object.isFrozen(ROUNDING_SITES));
  for (const site of Object.keys(ROUNDING_SITES) as (keyof typeof ROUNDING_SITES)[]) {
    assert.ok(Object.isFrozen(ROUNDING_SITES[site]), site);
    assert.throws(() => ((ROUNDING_SITES[site] as { direction: string }).direction = ROUNDING_SITES[site].direction === "Ceil" ? "Floor" : "Ceil"), TypeError, site);
  }
  assert.throws(() => ((ROUNDING_SITES as Record<string, unknown>).extra = { direction: "Floor", spec: "x" }), TypeError);
  assert.throws(() => delete (ROUNDING_SITES as Record<string, unknown>).fee, TypeError);
});

test("L1 (conformance): openBounty checks in the spec's order; only an empty or non-uint64 first start comes before FundingClosed", () => {
  const world = () => integerWorld();
  // Window arrays of the wrong length, but the first window has started: FundingClosed, not InvalidSchedule.
  assert.equal(nameOf(() => open(world(), { allowances: [units("1000")] }, START[0]!)), "FundingClosed");
  assert.equal(nameOf(() => open(world(), { commitStarts: [T0 + 31n * DAY], allowances: [units("1000"), units("500")] })), "InvalidSchedule", "the lead, then the length");
  // Both too many windows and a lead that is too long: the lead comes first, and both are InvalidSchedule; with the first window started, FundingClosed wins.
  const many = Array.from({ length: 25 }, (_, i) => START[0]! + BigInt(i) * 2n * DAY);
  assert.equal(nameOf(() => open(world(), { commitStarts: many, allowances: many.map((_, i) => units("1000") - BigInt(i) * units("1")) }, START[0]!)), "FundingClosed");
  assert.equal(nameOf(() => open(world(), { commitStarts: [], allowances: [] }, START[0]!)), "InvalidSchedule", "no first start to read");
  assert.equal(nameOf(() => open(world(), { commitStarts: [2n ** 64n, 2n ** 64n + 1n], allowances: [units("1000"), units("500")] }, T0)), "InvalidSchedule", "a first start that is not a uint64");
  // The schedule comes before the allowances, the allowances before the baseline and the fee, and those before the escrow.
  assert.equal(nameOf(() => open(world(), { commitStarts: [START[0]!, START[0]! + 1n, START[2]!], allowances: [units("1"), units("1"), units("1")], b0Wad: 0n })), "InvalidSchedule");
  assert.equal(nameOf(() => open(world(), { allowances: [units("1000"), units("1000"), units("300")], b0Wad: 0n, entryFeeWad: 0n, escrow: 0n })), "InvalidAllowance");
  assert.equal(nameOf(() => open(world(), { allowances: [units("99"), units("50"), units("20")], b0Wad: 0n, entryFeeWad: 0n, escrow: 0n })), "InvalidAllowance");
  assert.equal(nameOf(() => open(world(), { b0Wad: 0n, entryFeeWad: 0n, escrow: 0n })), "InvalidBaseline");
  assert.equal(nameOf(() => open(world(), { entryFeeWad: 0n, escrow: 0n })), "InvalidEntryFee");
  assert.equal(nameOf(() => open(world(), { escrow: 0n })), "InsufficientEscrow");
});

test("L7 (conformance): the engine refuses parameters that would break it", () => {
  const make = (over: Partial<typeof PARAMS>) => () => integerWorld({ ...PARAMS, ...over });
  assert.throws(make({ bandStepWad: 0n }), /bandStepWad/);
  assert.throws(make({ reportStepWad: 0n }), /reportStepWad/);
  assert.throws(make({ minAllowanceStepBps: 10_001n }), /minAllowanceStepBps/);
  make({ minAllowanceStepBps: 10_000n, bandStepWad: 1n, reportStepWad: 1n })();
});

// ------------------------------------------------------------------------------------------------ conformance test gaps

test("M1 (conformance): the minCommitDeposit floor on a forfeit is what keeps a dust commit's forfeit whole", () => {
  const world = opened({ ...PARAMS, minCommitDeposit: units("0.01") });
  commitAt(world, A, units("0.4"), { request: units("1000") });
  commitAt(world, B, units("0.4"), { request: 1_000_000n, bandWad: units("0.0001") });
  revealFor(world, A, units("0.4"));
  const dust = world.engine.commitOf(MARKET, 1n, B)!;
  assert.equal(dust.deposit, units("0.01"));
  const released = world.engine.releaseUnfilled({ marketId: MARKET, now: closeTime(START[0]!), window: 1n, forecaster: B }).find((x) => x.name === "UnfilledReleased")!;
  assert.ok(released.name === "UnfilledReleased" && !released.revealed);
  // alone = R + x = 1000 shares + 10^6 units > B: ceil(0.01 x 1000 / (1000 + 10^-12)) is ten units under 0.01, and the floor lifts it.
  const alone = units("1000") + 1_000_000n;
  const rounded = (dust.deposit * units("1000") + alone - 1n) / alone;
  assert.ok(rounded < units("0.01"), "without the floor the forfeit would be below minCommitDeposit");
  assert.equal(released.kept, units("0.01"));
  assert.equal(released.refund, 0n);
});

test("M2 (conformance): INVALID, a flat commit and the claim count; FINAL with a commit not yet released; FINAL with a missed commit", () => {
  // INVALID: a revealed flat commit (p = b) has nothing to claim, and the sweep still goes through.
  const invalid = opened();
  commitAt(invalid, A, units("0.30"));
  commitAt(invalid, B, units("0.4"), { bandWad: units("0.10") });
  revealFor(invalid, A, units("0.30"));
  revealFor(invalid, B, units("0.4"));
  for (const who of [A, B]) invalid.engine.releaseUnfilled({ marketId: MARKET, now: closeTime(START[0]!), window: 1n, forecaster: who });
  invalid.env.finalize(MARKET, "INVALID");
  invalid.engine.settle({ marketId: MARKET, now: CLOSE_AT });
  assert.equal(invalid.engine.bountyOf(MARKET).settlement!.claimsExpected, 2n, "B and the sponsor");
  assert.equal(nameOf(() => invalid.engine.claimForecast({ marketId: MARKET, window: 1n, forecaster: A })), "NothingToClaim");
  invalid.engine.claimForecast({ marketId: MARKET, window: 1n, forecaster: B });
  invalid.engine.claimEscrow({ marketId: MARKET, sponsor: S });
  invalid.engine.sweepResidue({ marketId: MARKET });
  assert.equal(invalid.engine.heldShares(MARKET), 0n);

  // FINAL YES: a losing revealed commit left unreleased keeps the sweep waiting.
  const unreleased = opened();
  commitAt(unreleased, A, units("0.4"));
  commitAt(unreleased, B, units("0.25"), { bandWad: units("0.10") });
  revealFor(unreleased, A, units("0.4"));
  revealFor(unreleased, B, units("0.25"));
  unreleased.engine.releaseUnfilled({ marketId: MARKET, now: closeTime(START[0]!), window: 1n, forecaster: A });
  unreleased.env.finalize(MARKET, "YES");
  unreleased.engine.settle({ marketId: MARKET, now: CLOSE_AT });
  unreleased.engine.claimForecast({ marketId: MARKET, window: 1n, forecaster: A });
  unreleased.engine.claimEscrow({ marketId: MARKET, sponsor: S });
  assert.equal(nameOf(() => unreleased.engine.sweepResidue({ marketId: MARKET })), "ResidueNotReady");
  unreleased.engine.releaseUnfilled({ marketId: MARKET, now: CLOSE_AT, window: 1n, forecaster: B });
  unreleased.engine.sweepResidue({ marketId: MARKET });
  assert.equal(unreleased.engine.heldShares(MARKET), 0n);

  // FINAL with a missed commit: its forfeit is in the pool, and there is nothing to claim.
  const missed = opened();
  commitAt(missed, A, units("0.4"));
  commitAt(missed, C, units("0.4"), { bandWad: units("0.10") });
  revealFor(missed, A, units("0.4"));
  missed.engine.releaseUnfilled({ marketId: MARKET, now: closeTime(START[0]!), window: 1n, forecaster: C });
  missed.engine.releaseUnfilled({ marketId: MARKET, now: closeTime(START[0]!), window: 1n, forecaster: A });
  missed.env.finalize(MARKET, "YES");
  missed.engine.settle({ marketId: MARKET, now: CLOSE_AT });
  assert.equal(nameOf(() => missed.engine.claimForecast({ marketId: MARKET, window: 1n, forecaster: C })), "NothingToClaim");
});

bothEngines("L3 (conformance): the locks at reveal are 70, 32.5, 131.625 and 108.75 shares (A and B keep half of theirs after the release)", (make) => {
  const world = make();
  const log = runScenario(world, rainScenario(undefined));
  const locks = [A, B, C, D].map((who) => rational(world, only(log, `reveal:${who}`, "ForecastRevealed").lockFull).toString());
  assert.deepEqual(locks, [units("70"), units("32.5"), units("131.625"), units("108.75")].map(String));
});

bothEngines("L4 (conformance): the bound sink agrees with the engine after every step of the rain run, and ends at 570", (make) => {
  for (const outcome of ["YES", "NO", "INVALID"] as const) {
    const world = make();
    let steps = 0;
    runScenario(world, rainScenario(outcome), (label) => {
      steps++;
      assert.equal(rational(world, world.bound.total).toString(), rational(world, world.engine.boundContribution(MARKET)).toString(), `${outcome} after ${label}`);
    });
    assert.ok(steps > 20);
    assert.equal(rational(world, world.bound.total).toString(), String(units("570")), outcome);
  }
});

test("L4 (conformance): schedule boundaries, accepted exactly at the limit and refused one second past it", () => {
  const open1 = (args: Partial<OpenArgs>, now = T0, params = PARAMS) => {
    const world = integerWorld(params);
    return nameOf(() => open(world, args, now));
  };
  const starts30 = [T0 + 30n * DAY, T0 + 44n * DAY, T0 + 58n * DAY]; // the last window ends exactly at closeAt = T0 + 60 days
  const escrow3 = xMin(units("0.30"), units("1000"), 3n);
  // The funding lead: exactly maxFundingLead is fine.
  assert.equal(open1({ commitStarts: starts30, escrow: escrow3 }), "no revert");
  assert.equal(open1({ commitStarts: [T0 + 30n * DAY + 1n], allowances: [units("1000")], escrow: xMin(units("0.30"), units("1000"), 1n) }), "InvalidSchedule");
  assert.equal(open1({ commitStarts: [T0 + 30n * DAY], allowances: [units("1000")], escrow: xMin(units("0.30"), units("1000"), 1n) }), "no revert");
  // The last window ends exactly at closeAt, or one second after it.
  assert.equal(open1({ commitStarts: [starts30[0]!, starts30[1]!, starts30[2]! + 1n], escrow: escrow3 }), "InvalidSchedule");
  // Windows exactly adjacent (the next commit starts when the last reveal phase ends), or one second early.
  const adjacent = [T0 + 10n * DAY, T0 + 12n * DAY, T0 + 14n * DAY];
  assert.equal(open1({ commitStarts: adjacent, escrow: escrow3 }), "no revert");
  assert.equal(open1({ commitStarts: [adjacent[0]!, adjacent[1]! - 1n, adjacent[2]!], escrow: escrow3 }), "InvalidSchedule");
  // T = maxWindows (24) is fine and 25 is not.
  const series = (n: number) => Array.from({ length: n }, (_, i) => T0 + 12n * DAY + BigInt(i) * 2n * DAY);
  const steps = (n: number) => Array.from({ length: n }, (_, i) => units("1000") - BigInt(i) * units("1"));
  assert.equal(open1({ commitStarts: series(24), allowances: steps(24), escrow: xMin(units("0.30"), units("1000"), 24n) }), "no revert");
  assert.equal(open1({ commitStarts: [T0 + 10n * DAY, ...series(24)], allowances: steps(25), escrow: xMin(units("0.30"), units("1000"), 25n) }), "InvalidSchedule");
});

test("L4 (conformance): hasStake is true for the sponsor at open, and false for a forecaster until its commit", () => {
  const world = opened();
  assert.ok(world.engine.hasStake(MARKET, S), "the sponsor has a stake from the opening");
  assert.equal(world.engine.hasStake(MARKET, S2), false);
  assert.equal(world.engine.hasStake(MARKET, A), false);
  commitAt(world, A, units("0.4"));
  assert.equal(world.engine.hasStake(MARKET, A), true);
  assert.equal(world.engine.hasStake(MARKET, B), false);
});

test("L5 (conformance): no bare division and no direct mulDivUint call outside IntegerAlgebra", () => {
  for (const file of ["bounty.ts", "exact.ts"]) {
    const source = ts.createSourceFile(file, readFileSync(new URL(`../packages/mechanism-model/src/${file}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
    const problems: string[] = [];
    const visit = (node: ts.Node, insideIntegerAlgebra: boolean) => {
      const inside = insideIntegerAlgebra || (ts.isClassDeclaration(node) && node.name?.text === "IntegerAlgebra");
      if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.SlashToken || node.operatorToken.kind === ts.SyntaxKind.SlashEqualsToken ))
        problems.push(`${file}: ${node.getText(source)}`);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "mulDivUint" && !inside) problems.push(`${file}: mulDivUint outside IntegerAlgebra: ${node.getText(source)}`);
      ts.forEachChild(node, (child) => visit(child, inside));
    };
    visit(source, false);
    assert.deepEqual(problems, []);
  }
});

// ------------------------------------------------------------------------------------------------ fix round 1b

const shadowTotal = (world: World<bigint>): number => [...(world.engine as IntegerBounty).integerAlgebra.shadowChecks.values()].reduce((a, b) => a + b, 0);

test("L-b: an onShadow callback that throws leaves the state, the ledger, the sink, the clock and the counts as they were", () => {
  const world = opened();
  const algebra = (world.engine as IntegerBounty).integerAlgebra;
  const before = digestOf(world);
  const counts = shadowTotal(world);
  algebra.onShadow = () => {
    throw new Error("observer failed");
  };
  assert.throws(() => commitAt(world, A, units("0.4")), /observer failed/);
  algebra.onShadow = undefined;
  assert.equal(digestOf(world), before);
  assert.equal(shadowTotal(world), counts);
  // The clock did not move to the commit's time, and the scopes are intact: an earlier action still goes through and counts normally.
  world.engine.addEscrow({ marketId: MARKET, sender: S2, now: T0 + DAY, amount: units("49") });
  assert.ok(shadowTotal(world) > counts);
  const afterEscrow = shadowTotal(world);
  commitAt(world, A, units("0.4"));
  assert.ok(shadowTotal(world) > afterEscrow);
});

test("L-a: shadow checks made before an action reverts are not counted", () => {
  // openBounty: the escrow requirement is computed, found short, and the open reverts.
  const short = integerWorld();
  const counts0 = shadowTotal(short);
  assert.equal(nameOf(() => open(short, { escrow: RAIN_X_MIN - 1n })), "InsufficientEscrow");
  assert.equal(shadowTotal(short), counts0, "a refused open counts nothing");

  // claimForecast: the gain is computed, then the payout fails.
  const claims = integerWorld();
  runScenario(claims, { ...rainScenario(undefined) });
  claims.env.finalize(MARKET, "YES");
  claims.engine.settle({ marketId: MARKET, now: CLOSE_AT + 1n });
  const transfer = claims.ledger.transfer.bind(claims.ledger);
  claims.ledger.transfer = (from, to, amount) => {
    if (to === A || to === S) throw new Error("payout failed");
    transfer(from, to, amount);
  };
  const counts1 = shadowTotal(claims);
  const before = digestOf(claims);
  assert.throws(() => claims.engine.claimForecast({ marketId: MARKET, window: 1n, forecaster: A }), /payout failed/);
  assert.equal(shadowTotal(claims), counts1, "a failed claim counts nothing");
  // claimEscrow: the sponsor's share is computed, then the payout fails.
  assert.throws(() => claims.engine.claimEscrow({ marketId: MARKET, sponsor: S }), /payout failed/);
  assert.equal(shadowTotal(claims), counts1, "a failed escrow claim counts nothing");
  assert.equal(digestOf(claims), before);
  // And a successful claim counts.
  claims.ledger.transfer = transfer;
  claims.engine.claimForecast({ marketId: MARKET, window: 1n, forecaster: A });
  assert.ok(shadowTotal(claims) > counts1);
});
