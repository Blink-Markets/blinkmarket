import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BountyRevert,
  CheckedModel,
  INVARIANT_IDS,
  IncrementalInvariantChecker,
  IntegerBounty,
  InvariantChecker,
  InvariantViolation,
  Rational,
  TrajectoryDriftExceeded,
  checkTrajectoryDrift,
  guardLedger,
  type BountyEvent,
  type BountyView,
  type InvariantId,
  type Observation,
  type Outcome,
  type StepAction,
} from "../packages/mechanism-model/src/index.ts";
import {
  A,
  B,
  BOUNTIES,
  C,
  CLOSE_AT,
  D,
  DAY,
  MARKET,
  O,
  PARAMS,
  RAIN_ALLOWANCES,
  S,
  S2,
  SP,
  START,
  T0,
  closeTime,
  commitTime,
  exactWorld,
  integerWorld,
  revealTime,
  saltOf,
  units,
  xMin,
  type World,
} from "./mechanism-model-fixtures.ts";

// Plan section 2.4: each of I-1 to I-25 is asserted after every step. Every test below runs one scripted bounty through the
// checker, then replays the recorded observations with ONE of them tampered into a hand-built bad state, and requires that
// exactly this invariant reports it. The untampered replay must pass, so a test cannot pass by a checker that always fails.
//
// The incremental checker is held to the reference here: every replay below is also made through `IncrementalInvariantChecker`, twice
// (the observations as the reference reads them, and as the incremental model gives them, with only the accounts that moved in the
// ledger's `before` and `balances`), and it must report the same violation: the same invariants, step, message and digest.

// A little above X_min: adding escrow onto exactly X_min is the rounding edge where only the integer engine refuses (plan section 2.3).
const OPEN_ESCROW = xMin(units("0.30"), RAIN_ALLOWANCES[0]!, 3n) + 1_000n;
const SECURITY = { value: Rational.of(10n ** 24n), attackCost: Rational.of(10n ** 30n), multipleBps: 20_000n };

interface Step {
  label: string;
  action: StepAction;
}

const NAME: Record<string, string> = { [A]: "A", [B]: "B", [C]: "C", [D]: "D", [SP]: "SP", [O]: "O", [S]: "S", [S2]: "S2" };

/** A bounty with every path the invariants talk about: co-sponsor, an oversubscribed window, a missed commit that fits and one that does not, an exact-fill window, a juror vote that is refused. */
function script<N>(world: World<N>, outcome: Outcome | undefined): Step[] {
  const e = world.engine;
  const steps: Step[] = [];
  const add = (label: string, action: StepAction) => steps.push({ label, action });
  const commitment = (who: string, w: bigint, report: bigint) => e.commitmentOf(MARKET, w, who, report, saltOf(who, w));
  add("open", {
    type: "openBounty",
    marketId: MARKET,
    sender: S,
    now: T0,
    args: { b0Wad: units("0.30"), entryFeeWad: units("0.001"), commitStarts: START, allowances: RAIN_ALLOWANCES, escrow: OPEN_ESCROW, attributionURI: "ipfs://x" },
  });
  add("addEscrow:S2", { type: "addEscrow", marketId: MARKET, sender: S2, now: T0 + DAY, amount: units("100") });
  add("vote:O", { type: "vote", marketId: MARKET, voter: O });
  const plan = [
    { w: 1n, who: A, request: units("1000"), band: units("0.15"), report: units("0.40") as bigint | undefined },
    { w: 1n, who: B, request: units("1000"), band: units("0.10"), report: units("0.35") },
    { w: 1n, who: SP, request: units("100"), band: units("0.20"), report: undefined },
    { w: 2n, who: C, request: units("600"), band: units("0.25"), report: undefined },
    { w: 3n, who: D, request: units("300"), band: units("0.30"), report: units("0.85") },
  ];
  for (const w of [1n, 2n, 3n]) {
    const start = START[Number(w) - 1]!;
    const here = plan.filter((p) => p.w === w);
    for (const p of here)
      add(`commit:${NAME[p.who]}`, { type: "commit", marketId: MARKET, sender: p.who, now: commitTime(start), window: w, request: p.request, bandWad: p.band, commitment: commitment(p.who, w, p.report ?? 0n) });
    if (w === 1n) add("vote:A", { type: "vote", marketId: MARKET, voter: A });
    if (w === 1n) add("reveal:A:badSalt", { type: "reveal", marketId: MARKET, now: revealTime(start), window: w, forecaster: A, reportWad: units("0.40"), salt: saltOf(A, 9n) });
    for (const p of here)
      if (p.report !== undefined) add(`reveal:${NAME[p.who]}`, { type: "reveal", marketId: MARKET, now: revealTime(start), window: w, forecaster: p.who, reportWad: p.report, salt: saltOf(p.who, w) });
    add(`close:${w}`, { type: "closeWindow", marketId: MARKET, now: closeTime(start), window: w });
    for (const p of here) add(`release:${NAME[p.who]}`, { type: "releaseUnfilled", marketId: MARKET, now: closeTime(start), window: w, forecaster: p.who });
  }
  if (outcome === undefined) return steps;
  add("finalize", { type: "finalize", marketId: MARKET, outcome });
  add("settle", { type: "settle", marketId: MARKET, now: CLOSE_AT + 1n });
  for (const p of plan) add(`claim:${NAME[p.who]}`, { type: "claim", marketId: MARKET, window: p.w, forecaster: p.who });
  add("claimEscrow:S", { type: "claimEscrow", marketId: MARKET, sponsor: S });
  add("claimEscrow:S2", { type: "claimEscrow", marketId: MARKET, sponsor: S2 });
  add("sweep", { type: "sweep", marketId: MARKET });
  return steps;
}

interface Recorded<N> {
  steps: Step[];
  observations: Observation<N>[];
  world: World<N>;
  model: CheckedModel<N>;
}

function record<N>(world: World<N>, outcome: Outcome | undefined): Recorded<N> {
  const steps = script(world, outcome);
  const model = new CheckedModel<N>({
    engine: world.engine,
    ledger: world.ledger,
    env: world.env,
    params: PARAMS,
    algebra: world.algebra,
    shadow: world.engine instanceof IntegerBounty ? world.engine.integerAlgebra : undefined,
    bound: { total: () => world.bound.total },
    security: () => SECURITY,
    record: true,
  });
  for (const step of steps) model.apply(step.action);
  return { steps, observations: model.observations, world, model };
}

const YES = record(integerWorld(), "YES");
const NO = record(integerWorld(), "NO");
const INVALID = record(integerWorld(), "INVALID");
type Tamper = (o: Observation<bigint>) => Observation<bigint>;

function freshChecker(run: Recorded<bigint>): InvariantChecker<bigint> {
  return new InvariantChecker<bigint>(run.world.algebra, PARAMS, { commitmentOf: (m, t, f, r, s) => run.world.engine.commitmentOf(m, t, f, r, s) });
}

function incrementalChecker<N>(world: World<N>): IncrementalInvariantChecker<N> {
  return new IncrementalInvariantChecker<N>(world.algebra, PARAMS, { commitmentOf: (m, t, f, r, s) => world.engine.commitmentOf(m, t, f, r, s) });
}

type View<N> = (o: Observation<N>) => Observation<N>;
const asRecorded = <N>(o: Observation<N>): Observation<N> => o;

/**
 * A step as the incremental model gives it: the ledger's `before` and `balances` list only the accounts that moved, the three accounts of
 * the bounty contract and the accounts the step's events name, in the ledger's order.
 */
function asGiven<N>(o: Observation<N>): Observation<N> {
  const named = new Set<string>([PARAMS.selfAccount, PARAMS.treasuryAccount, PARAMS.burnAccount]);
  if (o.result.ok) for (const ev of o.result.events) for (const key of ["forecaster", "sponsor"] as const) if (key in ev) named.add((ev as unknown as Record<string, string>)[key]!);
  const keep = (account: string): boolean => named.has(account) || o.before.get(account) !== o.balances.get(account);
  return {
    ...o,
    before: new Map([...o.before].filter(([account]) => keep(account))),
    balances: new Map([...o.balances].filter(([account]) => keep(account))),
  };
}

/** What a violation says, whole: two checkers agree only if every part of it is the same. */
const described = (error: InvariantViolation): unknown => ({ name: error.name, invariant: error.invariant, step: error.step, digest: error.digest, message: error.message, violations: error.violations });

/** Feeds the observations before `index` as recorded, then the tampered one, each through `view`; returns the violation, if any. */
function replayWith(checker: InvariantChecker<bigint>, view: View<bigint>, run: Recorded<bigint>, index: number, tamper: Tamper): InvariantViolation | undefined {
  for (let i = 0; i < index; i++) checker.check(view(run.observations[i]!));
  try {
    checker.check(view(tamper(run.observations[index]!)));
  } catch (error) {
    if (error instanceof InvariantViolation) return error;
    throw error;
  }
  return undefined;
}

/** Feeds the observations before `index` as recorded, then the tampered one; returns the violation (or throws if there is none). */
function replayTampered(run: Recorded<bigint>, label: string, tamper: Tamper): InvariantViolation {
  const index = run.steps.findIndex((s) => s.label === label);
  assert.ok(index >= 0, `no step ${label}`);
  const violation = replayWith(freshChecker(run), asRecorded, run, index, tamper);
  if (violation === undefined) assert.fail(`${label}: the tampered observation was not caught`);
  assert.equal(violation.step, index, "the violation names the step");
  assert.match(violation.digest, /^0x[0-9a-f]{64}$/, "the violation carries a state digest");
  for (const view of [asRecorded, asGiven]) {
    const other = replayWith(incrementalChecker(run.world), view, run, index, tamper);
    assert.ok(other, `${label}: the incremental checker did not catch what the reference caught`);
    assert.deepEqual(described(other), described(violation), `${label}: the incremental checker reports another violation`);
  }
  return violation;
}

function caught(id: InvariantId, run: Recorded<bigint>, label: string, tamper: Tamper): void {
  const violation = replayTampered(run, label, tamper);
  assert.ok(
    violation.violations.some((v) => v.invariant === id),
    `${id} at ${label}: reported ${violation.violations.map((v) => `${v.invariant} (${v.detail})`).join("; ")}`,
  );
}

// ------------------------------------------------------------------------------------------------ tamper helpers

const bountyOf = (o: Observation<bigint>): BountyView<bigint> => {
  assert.ok(o.bounty, "the step has a bounty");
  return o.bounty;
};
const withBounty = (o: Observation<bigint>, patch: Partial<Record<keyof BountyView<bigint>, unknown>>): Observation<bigint> => ({ ...o, bounty: { ...bountyOf(o), ...patch } as BountyView<bigint> });
const withWindow = (o: Observation<bigint>, index: number, patch: Record<string, unknown>): Observation<bigint> => {
  const windows = bountyOf(o).windows.slice();
  windows[index] = { ...windows[index]!, ...patch } as (typeof windows)[number];
  return withBounty(o, { windows });
};
const withCommit = (o: Observation<bigint>, window: bigint, who: string, patch: Record<string, unknown>): Observation<bigint> => {
  const commits = new Map(bountyOf(o).commits);
  const key = `${window}:${who}`;
  const commit = commits.get(key);
  assert.ok(commit, `no commit ${key}`);
  commits.set(key, { ...commit, ...patch } as typeof commit);
  return withBounty(o, { commits });
};
const withBalance = (o: Observation<bigint>, account: string, delta: bigint): Observation<bigint> => ({
  ...o,
  balances: new Map([...o.balances].map(([a, v]) => [a, a === account ? v + delta : v] as const)),
});
const withEvents = (o: Observation<bigint>, change: (events: readonly BountyEvent<bigint>[]) => readonly BountyEvent<bigint>[]): Observation<bigint> => {
  assert.ok(o.result.ok, "the step succeeded");
  return { ...o, result: { ok: true, events: change(o.result.events) } };
};

// ------------------------------------------------------------------------------------------------ the checker on good runs

test("the scripted bounty passes every invariant on the integer engine, for YES, NO and INVALID", () => {
  for (const run of [YES, NO, INVALID]) {
    assert.ok(run.observations.length > 30);
    assert.ok(run.observations.some((o) => !o.result.ok), "the script includes refused steps");
    const checker = freshChecker(run);
    for (const o of run.observations) checker.check(o);
    // The incremental checker passes the same steps, and evaluates every invariant exactly as often.
    for (const view of [asRecorded, asGiven]) {
      const other = incrementalChecker(run.world);
      for (const o of run.observations) other.check(view(o));
      assert.deepEqual([...other.counts].sort(), [...checker.counts].sort());
      assert.equal(other.shadowRecords, checker.shadowRecords);
    }
  }
});

test("the scripted bounty passes every invariant on the exact engine", () => {
  for (const outcome of ["YES", "NO", "INVALID"] as const) {
    const world = exactWorld();
    const run = record(world, outcome);
    const checker = new InvariantChecker<Rational>(world.algebra, PARAMS, { commitmentOf: (m, t, f, r, s) => world.engine.commitmentOf(m, t, f, r, s) });
    for (const o of run.observations) checker.check(o);
    for (const view of [asRecorded, asGiven] as View<Rational>[]) {
      const other = incrementalChecker(world);
      for (const o of run.observations) other.check(view(o));
      assert.deepEqual([...other.counts].sort(), [...checker.counts].sort());
    }
  }
});

test("every invariant I-1 to I-25 is evaluated in the scripted runs", () => {
  assert.equal(INVARIANT_IDS.length, 25);
  for (let n = 1; n <= 25; n++) assert.ok(INVARIANT_IDS.includes(`I-${n}` as InvariantId), `I-${n}`);
  const totals = new Map<InvariantId, number>();
  for (const run of [YES, NO, INVALID]) for (const [id, count] of run.model.checker.counts) totals.set(id, (totals.get(id) ?? 0) + count);
  for (const id of INVARIANT_IDS) assert.ok((totals.get(id) ?? 0) > 0, `${id} was never evaluated`);
});

test("the integer runs made shadow checks, and the checker saw every one of them (I-23)", () => {
  for (const run of [YES, NO, INVALID]) {
    const algebra = (run.world.engine as IntegerBounty).integerAlgebra;
    const total = [...algebra.shadowChecks.values()].reduce((a, b) => a + b, 0);
    assert.ok(total > 30, "the run made shadow checks");
    assert.equal(run.model.checker.shadowRecords, total, "every shadow check reached the checker");
  }
});

test("a revert is a step too: the refused steps are recorded with the spec's error name and change nothing", () => {
  const refused = YES.observations.filter((o) => !o.result.ok).map((o) => (o.result.ok ? "" : o.result.revert));
  assert.ok(refused.includes("BadPreimage"));
  assert.ok(refused.includes("JurorConflict"));
  assert.ok(refused.includes("NothingToClaim"));
});

// ------------------------------------------------------------------------------------------------ one hand-built bad state per invariant

test("I-1: a sponsor paid more than its share of the escrow is caught", () =>
  caught("I-1", YES, "claimEscrow:S", (o) =>
    withEvents(o, (events) => events.map((ev) => (ev.name === "SponsorClaimed" ? { ...ev, amount: (bountyOf(o).escrowOf.get(S) ?? 0n) + 1n } : ev))),
  ));

test("I-2: a schedule that does not strictly decrease is caught", () =>
  caught("I-2", YES, "open", (o) => withBounty(o, { allowances: [bountyOf(o).allowances[0]!, bountyOf(o).allowances[0]!, bountyOf(o).allowances[2]!] })));

test("I-3: a change of b0 after the first commit start is caught", () => caught("I-3", YES, "commit:A", (o) => withBounty(o, { b0Wad: bountyOf(o).b0Wad + 1n })));

test("I-4: an escrow below the requirement is caught", () => caught("I-4", YES, "open", (o) => withBounty(o, { escrow: xMin(units("0.30"), RAIN_ALLOWANCES[0]!, 3n) - 1n })));

test("I-5: a bounty contract balance below what the bounties hold is caught", () => caught("I-5", YES, "reveal:A", (o) => withBalance(o, BOUNTIES, -1n)));

test("I-6: a window filled beyond its allowance is caught", () =>
  caught("I-6", YES, "close:1", (o) => withWindow(o, 0, { filled: bountyOf(o).allowances[0]! + 1n })));

test("I-7: a lock above the deposit is caught", () =>
  caught("I-7", YES, "reveal:A", (o) => withCommit(o, 1n, A, { lockFull: (bountyOf(o).commits.get(`1:${A}`)?.deposit ?? 0n) + 1n })));

test("I-8: a forfeit below the lock a revealed report in the band would have kept is caught", () =>
  caught("I-8", YES, "release:SP", (o) => withCommit(o, 1n, SP, { kept: 0n })));

test("I-9: a payout that breaks gain + lock = 2 e |p - b| / W by more than 2 base units is caught", () =>
  caught("I-9", YES, "release:A", (o) => withCommit(o, 1n, A, { kept: (bountyOf(o).commits.get(`1:${A}`)?.kept ?? 0n) + 10n })));

test("I-10: a baseline outside the weighted mean's range is caught", () =>
  caught("I-10", YES, "close:1", (o) => withBounty(o, { baselines: [...bountyOf(o).baselines.slice(0, -1), bountyOf(o).baselines[bountyOf(o).baselines.length - 1]! + units("0.2")] })));

test("I-11: a baseline that moved outside a window close is caught", () =>
  caught("I-11", YES, "commit:C", (o) => withBounty(o, { baselines: [bountyOf(o).baselines[0]! + 1n, ...bountyOf(o).baselines.slice(1)] })));

test("I-12: a security bound that is broken is caught", () =>
  caught("I-12", YES, "commit:A", (o) => ({ ...o, security: { value: Rational.of(10n ** 30n), attackCost: Rational.of(10n ** 24n), multipleBps: 20_000n } })));

test("I-13: a window that counts a different bound than min(cap, U) is caught", () =>
  caught("I-13", YES, "commit:A", (o) => withWindow(o, 0, { countedBound: bountyOf(o).windows[0]!.countedBound + 1n })));

test("I-14: what a bounty holds differing from what came in minus what went out is caught", () =>
  caught("I-14", YES, "reveal:B", (o) => ({ ...o, held: new Map([...o.held].map(([m, v]) => [m, v + 1n] as const)) })));

test("I-15: a sponsor refunded less than X_j on INVALID is caught", () =>
  caught("I-15", INVALID, "claimEscrow:S", (o) => withEvents(o, (events) => events.map((ev) => (ev.name === "SponsorClaimed" ? { ...ev, amount: ev.amount - 1n } : ev)))));

test("I-16: a claim before settlement is caught", () =>
  caught("I-16", YES, "reveal:A", (o) =>
    withEvents(o, (events) => [...events, { name: "ForecastClaimed", marketId: MARKET, window: 1n, forecaster: A, amount: 1n } as BountyEvent<bigint>]),
  ));

test("I-17: a second commit for one (market, window, forecaster) is caught", () =>
  caught("I-17", YES, "commit:B", (o) => {
    const commits = new Map(bountyOf(o).commits);
    commits.set("1:duplicate", { ...commits.get(`1:${B}`)!, forecaster: B });
    return withBounty(o, { commits });
  }));

test("I-18: a reveal that succeeds with a preimage that does not hash to the commitment is caught", () =>
  caught("I-18", YES, "reveal:A", (o) => ({ ...o, action: { ...(o.action as Extract<StepAction, { type: "reveal" }>), salt: saltOf(A, 77n) } })));

test("I-18: a refused reveal whose preimage is right is caught", () =>
  caught("I-18", YES, "reveal:A:badSalt", (o) => ({ ...o, action: { ...(o.action as Extract<StepAction, { type: "reveal" }>), salt: saltOf(A, 1n) } })));

test("I-19: windows whose phases are out of order are caught", () =>
  caught("I-19", YES, "open", (o) => withWindow(o, 0, { commitEnd: bountyOf(o).windows[0]!.revealEnd })));

test("I-19: an action that moves the clock backwards is caught", () => caught("I-19", YES, "commit:B", (o) => ({ ...o, clock: o.clock - 1n })));

test("I-20: a committing forecaster that is not marked as exposed is caught", () =>
  caught("I-20", YES, "commit:A", (o) => withBounty(o, { hasStake: new Set([...bountyOf(o).hasStake].filter((a) => a !== A)) })));

test("I-20: an accepted juror vote by an address with exposure is caught", () => caught("I-20", YES, "vote:A", (o) => ({ ...o, result: { ok: true, events: [] }, voters: [A] })));

test("I-21: a sponsor's share of the escrow changing after the first commit start is caught", () =>
  caught("I-21", YES, "commit:B", (o) => withBounty(o, { escrowOf: new Map([...bountyOf(o).escrowOf].map(([a, v]) => [a, a === S ? v + 1n : v] as const)) })));

test("I-22: shares reaching an address that is not a forecaster, a sponsor, the treasury or the burn address are caught", () =>
  caught("I-22", YES, "close:1", (o) => withBalance(o, O, 1n)));

test("I-22: an entry fee outside its bounds is caught", () => caught("I-22", YES, "open", (o) => withBounty(o, { entryFeeWad: PARAMS.maxEntryFeeWad + 1n })));

test("I-23: a rounding that is off by a unit or goes the wrong way is caught", () =>
  caught("I-23", YES, "commit:A", (o) => ({ ...o, shadow: o.shadow.map((r, i) => (i === 0 ? { ...r, result: r.result + 5n } : r)) })));

test("I-23: a commit that produced no shadow check on the integer engine is caught", () => caught("I-23", YES, "commit:A", (o) => ({ ...o, shadow: [] })));

test("I-24: a residue of a billion base units is caught", () =>
  caught("I-24", YES, "sweep", (o) =>
    withEvents(o, (events) => events.map((ev) => (ev.name === "ResidueBurned" ? { ...ev, amount: ev.amount + 1_000_000_000n } : ev))),
  ));

test("I-24: a sweep before every claim counted at settle was made is caught", () => {
  // Leave the last sponsor claim out of the history: the checker has then counted fewer claims than settle expected.
  const at = YES.steps.findIndex((s) => s.label === "sweep");
  const skip = YES.steps.findIndex((s) => s.label === "claimEscrow:S2");
  assert.ok(at > skip && skip > 0);
  const messages: string[] = [];
  for (const checker of [freshChecker(YES), incrementalChecker(YES.world)]) {
    for (let i = 0; i < at; i++) if (i !== skip) checker.check(YES.observations[i]!);
    assert.throws(
      () => checker.check(YES.observations[at]!),
      (error: unknown) => {
        if (!(error instanceof InvariantViolation)) return false;
        messages.push(error.message);
        return error.violations.some((v) => v.invariant === "I-24");
      },
    );
  }
  assert.equal(messages[1], messages[0], "the incremental checker reports the same violation");
});

test("I-25: a call to the vault's redeem, deposit, mint, withdraw or a max* function is caught", () => {
  for (const call of ["redeem", "deposit", "mint", "withdraw", "maxWithdraw"]) caught("I-25", YES, "commit:A", (o) => ({ ...o, vaultCalls: [call] }));
});

test("I-25: the guarded ledger throws when the bounty reaches for the vault's functions, and records what it did call", () => {
  const world = integerWorld();
  const guard = guardLedger(world.ledger);
  guard.ledger.balanceOf(S);
  guard.ledger.snapshot();
  assert.deepEqual(guard.drain(), ["balanceOf", "snapshot"]);
  assert.deepEqual(guard.drain(), []);
  for (const forbidden of ["deposit", "mint", "withdraw", "redeem", "maxRedeem", "maxDeposit"])
    assert.throws(() => (guard.ledger as unknown as Record<string, () => void>)[forbidden]!(), /I-25/, forbidden);
});

// ------------------------------------------------------------------------------------------------ the violation record

test("a violation names the invariant, the step and a digest of the state, and lists every invariant it broke", () => {
  const violation = replayTampered(YES, "commit:A", (o) => withBounty(withBalance(o, BOUNTIES, -1n), { b0Wad: bountyOf(o).b0Wad + 1n }));
  assert.equal(violation.name, "InvariantViolation");
  const ids = violation.violations.map((v) => v.invariant);
  assert.ok(ids.includes("I-3") && ids.includes("I-5"), ids.join(","));
  assert.equal(violation.invariant, violation.violations[0]!.invariant);
  assert.match(violation.message, new RegExp(`${violation.invariant}.*step ${violation.step}`));
});

test("the same observations give the same digest", () => {
  const first = replayTampered(YES, "open", (o) => withBounty(o, { b0Wad: bountyOf(o).b0Wad + 1n }));
  const second = replayTampered(YES, "open", (o) => withBounty(o, { b0Wad: bountyOf(o).b0Wad + 1n }));
  assert.equal(first.digest, second.digest);
  const other = replayTampered(YES, "open", (o) => withBounty(o, { b0Wad: bountyOf(o).b0Wad + 2n }));
  assert.notEqual(first.digest, other.digest);
});

// ------------------------------------------------------------------------------------------------ the model errors stay loud

test("a model error is not a strategy revert: it passes through the checked model unchanged", () => {
  const world = integerWorld();
  const run = record(world, undefined);
  assert.throws(() => run.model.apply({ type: "closeWindow", marketId: MARKET, now: T0, window: 1n }), { name: "ClockWentBackwards" });
  const fresh = integerWorld();
  const model = new CheckedModel<bigint>({ engine: fresh.engine, ledger: fresh.ledger, env: fresh.env, params: PARAMS, algebra: fresh.algebra, shadow: (fresh.engine as IntegerBounty).integerAlgebra });
  model.apply(script(fresh, undefined)[0]!.action);
  assert.throws(
    () => model.apply({ type: "commit", marketId: MARKET, sender: A, now: START[0]! + 1n, window: 1n, request: 1n, bandWad: units("0.1"), commitment: "0x1234" }),
    { name: "MalformedCommitment" },
  );
  assert.ok(!(new Error("x") instanceof BountyRevert));
});

// ------------------------------------------------------------------------------------------------ trajectory drift (plan section 2.3)

function pairRun(outcome: Outcome | undefined) {
  const integer = record(integerWorld(), outcome);
  const exact = record(exactWorld(), outcome);
  const views = <N>(run: Recorded<N>) => new Map([[MARKET, run.world.engine.bountyOf(MARKET)]]);
  return {
    integer,
    exact,
    input: {
      integer: { views: views(integer), balances: new Map([...integer.model.balances()]) },
      exact: { views: views(exact), balances: new Map([...exact.model.balances()]) },
      escrowHistory: new Map([[MARKET, [OPEN_ESCROW, OPEN_ESCROW + units("100")]]]),
      params: PARAMS,
    },
  };
}

test("trajectory drift: the integer run stays within the derived bound of the exact run, and the bound is not vacuous", () => {
  for (const outcome of ["YES", "NO", "INVALID"] as const) {
    const { input } = pairRun(outcome);
    const report = checkTrajectoryDrift(input);
    assert.ok(report.maxAccountDrift.gt(Rational.ZERO) || outcome === "INVALID", `${outcome}: the engines differ somewhere`);
    assert.ok(report.maxAccountDrift.lte(report.maxAccountBound), `${outcome}: drift ${report.maxAccountDrift} bound ${report.maxAccountBound}`);
    assert.ok(report.maxAccountBound.gt(Rational.ZERO) && report.maxAccountBound.lt(Rational.of(10n ** 24n)), "the bound is finite and far below the amounts");
    assert.ok(report.maxBaselineDrift.lte(report.maxBaselineBound));
    assert.ok(report.maxBaselineBound.lte(Rational.of(BigInt(START.length * 4))), "the baseline bound is about one base unit per closed window");
    assert.ok(report.allowanceDrift.gte(Rational.ZERO));
  }
});

test("trajectory drift: an amount that moved by more than the bound is caught", () => {
  const { input } = pairRun("YES");
  const exact = new Map(input.exact.balances);
  exact.set(S, (exact.get(S) ?? Rational.ZERO).add(Rational.of(10n ** 30n)));
  assert.throws(() => checkTrajectoryDrift({ ...input, exact: { ...input.exact, balances: exact } }), TrajectoryDriftExceeded);
});

test("trajectory drift: a baseline that moved by more than the bound is caught", () => {
  const { input } = pairRun("YES");
  const view = input.exact.views.get(MARKET)!;
  const baselines = view.baselines.map((b, i) => (i === 1 ? b.add(Rational.of(1000n)) : b));
  assert.throws(() => checkTrajectoryDrift({ ...input, exact: { ...input.exact, views: new Map([[MARKET, { ...view, baselines }]]) } }), TrajectoryDriftExceeded);
});

test("trajectory drift: an allowance that moved by more than the scaling bound is caught", () => {
  const { input } = pairRun("YES");
  const view = input.integer.views.get(MARKET)!;
  const allowances = view.allowances.map((b, i) => (i === 0 ? b - 1_000_000n : b));
  assert.throws(() => checkTrajectoryDrift({ ...input, integer: { ...input.integer, views: new Map([[MARKET, { ...view, allowances }]]) } }), TrajectoryDriftExceeded);
});
