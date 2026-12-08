import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CheckedModel,
  IncrementalInvariantChecker,
  InvariantChecker,
  IntegerBounty,
  IntegerShareLedger,
  IntegerAlgebra,
  type BountyView,
  type CommitState,
  type Observation,
  type Outcome,
} from "../packages/mechanism-model/src/index.ts";
import { Q13_PARAMS, ScenarioFailure, runInvariantScenarios } from "../scripts/q13/scenarios.ts";
import { Arena, bandFor, equalStepAllowances, toUnits, type Play } from "../scripts/q13/strategies/g1-arena.ts";
import * as t48 from "../scripts/q13/strategies/t-48.ts";

// The reference invariant checker reads every commit and the balance of every account on every step, so a step costs what the whole
// bounty costs and a cell of K x windows commits costs about (K x windows)^2. The incremental checker (`IncrementalInvariantChecker`,
// reached through `CheckedModel`'s `checker: "incremental"`) gives a step what it touched. These tests hold it to the reference:
// the same answers, the same counts, the same violation when a step is broken, and a cost per step that does not grow with the
// number of commits. tests/mechanism-model-invariants.test.ts replays its hand-built bad states through both checkers as well.

const WAD = 10n ** 18n;

// ------------------------------------------------------------------------------------------------ what a step reads

interface Reads {
  readonly action: string;
  readonly ok: boolean;
  readonly closed: boolean;
  /** `get` and `has` calls on the commits and the stakes. */
  readonly lookups: number;
  /** Walks over every commit or stake (an iterator, `values`, `keys`, `entries` or `forEach`). */
  readonly walks: number;
  /** The accounts the step's `before` and `balances` list. */
  readonly accounts: number;
}

/** A view of a map or a set that counts what is asked of it and answers as the real one does. */
function counting<T extends object>(target: T, tally: { lookups: number; walks: number }): T {
  return new Proxy(target, {
    get(object, key) {
      const member: unknown = Reflect.get(object, key, object);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        if (key === "get" || key === "has") tally.lookups++;
        else tally.walks++;
        return (member as (...a: unknown[]) => unknown).apply(object, args);
      };
    },
  });
}

/** Plays a cell of T-48's shape (K dust commits in one window, never revealed; every release; settle and claims) and records what each step read. */
function readsOf(identities: number, checker: "full" | "incremental", outcome: Outcome = "INVALID"): Reads[] {
  const reads: Reads[] = [];
  const pending: { observation: Observation<bigint>; tally: { lookups: number; walks: number } }[] = [];
  const arena = new Arena({
    b0Wad: toUnits("0.5"),
    entryFeeWad: toUnits("0.0002"),
    allowances: equalStepAllowances(toUnits("1000"), 1),
    identities,
    checker,
    mutate: (o) => {
      if (!o.bounty) return o;
      const tally = { lookups: 0, walks: 0 };
      const watched = { ...o.bounty, commits: counting(o.bounty.commits, tally), hasStake: counting(o.bounty.hasStake, tally) } as BountyView<bigint>;
      const observed: Observation<bigint> = { ...o, bounty: watched };
      // The checker reads the observation after this returns: the tally is read at the next step, when it is complete.
      pending.push({ observation: observed, tally });
      return observed;
    },
  });
  const flush = (): void => {
    for (const { observation, tally } of pending.splice(0)) {
      reads.push({
        action: observation.action.type,
        ok: observation.result.ok,
        closed: observation.result.ok && observation.result.events.some((e) => e.name === "WindowClosed"),
        lookups: tally.lookups,
        walks: tally.walks,
        accounts: observation.balances.size,
      });
    }
  };
  const ids = Array.from({ length: identities }, (_, i) => i);
  const plays: Play[] = ids.map((id) => ({ id, request: 1n, report: arena.baselineBefore(1), band: Q13_PARAMS.bandStepWad, reveal: false }));
  arena.playWindow(1, plays);
  flush();
  arena.finish(outcome);
  flush();
  return reads;
}

/** The steps that touch one commit and recompute nothing else: no window closes, nothing settles or sweeps, nothing is refused. */
const steady = (reads: readonly Reads[]): Reads[] => reads.filter((r) => r.ok && !r.closed && ["commit", "reveal", "releaseUnfilled", "claim", "claimEscrow"].includes(r.action));

test("the reference reads every commit and every account on a step: its cost grows with the bounty (the cause of the quadratic cost)", () => {
  const small = steady(readsOf(20, "full"));
  const large = steady(readsOf(60, "full"));
  assert.ok(small.length > 40 && large.length > 120);
  assert.ok(small.every((r) => r.walks > 0 || r.action !== "commit"), "a commit makes the reference walk the commits");
  assert.ok(Math.min(...large.map((r) => r.accounts)) >= 60, "the reference's ledger lists every account on every step");
  assert.ok(Math.min(...small.map((r) => r.accounts)) >= 20);
});

test("the incremental checker reads a few commits and a few accounts on a step, however many there are", () => {
  const small = steady(readsOf(20, "incremental"));
  const large = steady(readsOf(60, "incremental"));
  assert.ok(small.length > 40 && large.length > 120, "the steps that touch one commit were played");
  for (const reads of [small, large]) {
    assert.equal(Math.max(...reads.map((r) => r.walks)), 0, "no step walks the commits");
    assert.ok(Math.max(...reads.map((r) => r.lookups)) <= 12, `a step looks up ${Math.max(...reads.map((r) => r.lookups))} commits or stakes`);
    assert.ok(Math.max(...reads.map((r) => r.accounts)) <= 8, `a step lists ${Math.max(...reads.map((r) => r.accounts))} accounts`);
  }
  assert.equal(Math.max(...large.map((r) => r.lookups)), Math.max(...small.map((r) => r.lookups)), "three times the commits, the same reads per step");
  assert.equal(Math.max(...large.map((r) => r.accounts)), Math.max(...small.map((r) => r.accounts)));
});

// ------------------------------------------------------------------------------------------------ the same answers

interface Summary {
  readonly digest: string;
  readonly steps: number;
  readonly counts: [string, number][];
  readonly shadowRecords: number;
  readonly shadowChecks: number;
  readonly events: number;
  readonly nets: string[];
  readonly closing: string;
}

/** A bounty of three windows and nine identities: reveals, missed commits, a flat report, a clamped one, both sides of the baseline. */
function summaryOf(checker: "full" | "incremental", outcome: Outcome): Summary {
  const count = 9;
  const arena = new Arena({ b0Wad: toUnits("0.4"), entryFeeWad: toUnits("0.0002"), allowances: equalStepAllowances(toUnits("5000"), 3), identities: count, checker });
  for (let t = 1; t <= 3; t++) {
    const baseline = arena.baselineBefore(t);
    const plays: Play[] = [];
    for (let i = 0; i < count; i++) {
      const report = i % 3 === 0 ? baseline : baseline + (i % 2 === 0 ? 1n : -1n) * BigInt(i + t) * 10n ** 16n;
      const clamped = report < 0n ? 10n ** 16n : report > WAD ? WAD : report;
      plays.push({ id: i, request: toUnits(String(100 * (i + 1))), report: clamped, ...(i % 4 === 3 ? { reveal: false } : {}), ...(i === 5 ? { band: bandFor(clamped, baseline) + Q13_PARAMS.bandStepWad } : {}) });
    }
    arena.playWindow(t, plays);
  }
  const closing = arena.finish(outcome);
  const model = arena.world.integer.model;
  return {
    digest: arena.world.seal(),
    steps: arena.steps,
    counts: [...model.checker.counts].sort(),
    shadowRecords: model.checker.shadowRecords,
    shadowChecks: arena.shadowChecks(),
    events: arena.events.length,
    nets: Array.from({ length: count }, (_, i) => String(arena.net([i]))),
    closing: `${closing.fees}:${closing.forfeits}:${closing.settlement?.sponsorRefund}:${closing.settlement?.burned}`,
  };
}

test("an arena checked incrementally plays what an arena checked by the reference plays: the digest, every count, every net, at YES, NO and INVALID", () => {
  for (const outcome of ["YES", "NO", "INVALID"] as const) {
    const reference = summaryOf("full", outcome);
    assert.ok(reference.steps > 60 && reference.shadowRecords > 100);
    assert.deepEqual(summaryOf("incremental", outcome), reference, outcome);
  }
});

test("T-48's cells give the same figures under the reference and under the incremental checker, at every outcome", () => {
  const cells: [number, number, string][] = [
    [1, 1, "0"],
    [2, 2, "0.01"],
    [7, 3, "0.1"],
    [30, 1, "1"],
    [12, 4, "0.01"],
  ];
  for (const [identities, windows, minCommitDeposit] of cells)
    for (const outcome of ["YES", "NO", "INVALID"] as const) {
      const cell = t48.cellOf({ identities, windows, minCommitDeposit });
      assert.deepEqual(t48.run(cell, outcome), t48.run(cell, outcome, { checker: "full" }), `${t48.cellId(cell)} at ${outcome}`);
    }
});

test("random scenarios checked incrementally give the report of the reference: the digest, the counts of every invariant, the reverts, the drift", () => {
  for (const [scenarios, seed] of [[60, 1n], [40, 7n]] as const) {
    const reference = runInvariantScenarios({ scenarios, seed });
    assert.ok(reference.steps > 1000);
    assert.deepEqual(runInvariantScenarios({ scenarios, seed, checker: "incremental" }), reference, `seed ${seed}`);
  }
});

// ------------------------------------------------------------------------------------------------ the same violation

type Tamper = (o: Observation<bigint>, scenario: number) => Observation<bigint>;

/** Runs scenarios with a step broken and returns what the failure says (or fails if none is raised). */
function failureOf(checker: "full" | "incremental", tamper: Tamper): { message: string; index: number; seed: bigint } {
  try {
    runInvariantScenarios({ scenarios: 6, seed: 4n, mutate: tamper, ...(checker === "incremental" ? { checker } : {}) });
  } catch (error) {
    if (error instanceof ScenarioFailure) return { message: error.message, index: error.index, seed: error.seed };
    throw error;
  }
  throw new assert.AssertionError({ message: `${checker}: the broken step was not caught` });
}

type Commit = Readonly<CommitState<bigint>>;

/** The commits of a view with every commit passed through `patch` on the way out: a stored commit that is not what the engine stored. */
function patched(base: ReadonlyMap<string, Commit>, patch: (key: string, commit: Commit) => Commit): ReadonlyMap<string, Commit> {
  const self: ReadonlyMap<string, Commit> = {
    get size() {
      return base.size;
    },
    get: (key) => {
      const commit = base.get(key);
      return commit && patch(key, commit);
    },
    has: (key) => base.has(key),
    keys: () => base.keys(),
    *entries() {
      for (const [key, commit] of base) yield [key, patch(key, commit)] as [string, Commit];
      return undefined;
    },
    *values() {
      for (const [key, commit] of base) yield patch(key, commit);
      return undefined;
    },
    forEach(callback) {
      for (const [key, commit] of self) callback(commit, key, self);
    },
    [Symbol.iterator]() {
      return self.entries();
    },
  };
  return self;
}

test("a step broken in the bounty, the totals, the reading of the security bound or the shadow records is reported identically by both checkers", () => {
  const at = (scenario: number, step: number, change: (o: Observation<bigint>) => Observation<bigint>): Tamper => (o, s) => (s === scenario && o.step === step ? change(o) : o);
  const bounty = (o: Observation<bigint>, patch: Record<string, unknown>): Observation<bigint> => ({ ...o, bounty: { ...o.bounty!, ...patch } as BountyView<bigint> });
  /** The first successful step of this action type in a scenario, broken by `change`. */
  const onFirst = (scenario: number, type: string, change: (o: Observation<bigint>, bounty: BountyView<bigint>) => Observation<bigint>): Tamper => {
    let done = false;
    return (o, s) => {
      if (done || s !== scenario || o.action.type !== type || !o.result.ok || !o.bounty) return o;
      done = true;
      return change(o, o.bounty);
    };
  };
  /** The commit that step touched is stored wrongly. */
  const firstOf = (scenario: number, type: string, patch: (commit: Commit) => Commit): Tamper =>
    onFirst(scenario, type, (o, view) => {
      const touched = o.result.ok ? o.result.events.flatMap((e) => ("forecaster" in e && "window" in e ? [`${e.window}:${e.forecaster}`] : [])) : [];
      return bounty(o, { commits: patched(view.commits, (key, commit) => (touched.includes(key) ? patch(commit) : commit)) });
    });
  /** The window that step acted on is stored wrongly. */
  const windowOf = (scenario: number, type: string, patch: (w: BountyView<bigint>["windows"][number]) => Record<string, unknown>): Tamper =>
    onFirst(scenario, type, (o, view) => {
      const t = "window" in o.action ? Number(o.action.window) - 1 : -1;
      return bounty(o, { windows: view.windows.map((w, i) => (i === t ? { ...w, ...patch(w) } : w)) });
    });
  const cases: [string, () => Tamper][] = [
    ["the entry fee stored with a new commit off by one", () => firstOf(1, "commit", (c) => ({ ...c, fee: c.fee + 1n }))],
    ["a new commit stored as revealed", () => firstOf(2, "commit", (c) => ({ ...c, revealed: true, report: 0n, lockFull: 0n }))],
    ["the report stored with a reveal off", () => firstOf(0, "reveal", (c) => ({ ...c, report: (c.report ?? 0n) + 1n }))],
    ["the lock stored with a reveal off", () => firstOf(1, "reveal", (c) => ({ ...c, lockFull: (c.lockFull ?? 0n) + 1n }))],
    ["the lock kept by a release off", () => firstOf(0, "releaseUnfilled", (c) => ({ ...c, kept: (c.kept ?? 0n) + 1n }))],
    ["a commit that a claim did not mark as claimed", () => firstOf(1, "claim", (c) => ({ ...c, claimed: false }))],
    ["the bound a window counts off by one after a commit", () => windowOf(0, "commit", (w) => ({ countedBound: w.countedBound + 1n }))],
    ["the unrevealed bound of a window off by one after a commit", () => windowOf(1, "commit", (w) => ({ preRevealBound: w.preRevealBound + 1n }))],
    ["the revealed bound of a window off by one after a reveal", () => windowOf(2, "reveal", (w) => ({ revealedBound: w.revealedBound + 1n }))],
    ["b0 changed after the first commit start", () => at(2, 20, (o) => (o.bounty ? bounty(o, { b0Wad: o.bounty.b0Wad + 1n }) : o))],
    ["the fees F off by one", () => at(1, 14, (o) => (o.bounty ? bounty(o, { fees: o.bounty.fees + 1n }) : o))],
    ["a window counting a different bound", () => at(0, 12, (o) => (o.bounty ? bounty(o, { windows: o.bounty.windows.map((w, i) => (i === 0 ? { ...w, countedBound: w.countedBound + 1n } : w)) }) : o))],
    ["what a bounty holds off by one", () => at(3, 9, (o) => ({ ...o, held: new Map([...o.held].map(([m, v]) => [m, v + 1n] as const)) }))],
    ["the contract's balance below what it holds", () => at(1, 11, (o) => ({ ...o, balances: new Map([...o.balances].map(([a, v]) => [a, a === Q13_PARAMS.selfAccount ? v - 1n : v] as const)) }))],
    ["a clock that goes backwards", () => at(2, 8, (o) => ({ ...o, clock: o.clock - 1n }))],
    ["a security bound that is broken", () => at(4, 7, (o) => ({ ...o, security: { value: o.security?.value.add(o.security.attackCost) ?? o.security!.value, attackCost: o.security!.attackCost, multipleBps: 20_000n } }))],
    ["a rounding off by five", () => at(1, 6, (o) => ({ ...o, shadow: o.shadow.map((r, i) => (i === 0 ? { ...r, result: r.result + 5n } : r)) }))],
    ["a call to the vault's redeem", () => at(2, 5, (o) => ({ ...o, vaultCalls: ["redeem"] }))],
  ];
  for (const [name, make] of cases) {
    const reference = failureOf("full", make());
    assert.match(reference.message, /I-\d+/);
    assert.deepEqual(failureOf("incremental", make()), reference, name);
  }
});

// ------------------------------------------------------------------------------------------------ the engine under it

/** A small bounty (five identities, two windows, a mix of reveals and misses) on the integer engine, left open before the last release. */
function openArena(): Arena {
  const arena = new Arena({ b0Wad: toUnits("0.5"), entryFeeWad: toUnits("0.0002"), allowances: equalStepAllowances(toUnits("2000"), 2), identities: 5 });
  for (let t = 1; t <= 2; t++) {
    const baseline = arena.baselineBefore(t);
    arena.playWindow(
      t,
      [0, 1, 2, 3, 4].map((id) => ({ id, request: toUnits(String(50 * (id + 1))), report: baseline + BigInt(id - 2) * 10n ** 16n, ...(id === 4 ? { reveal: false } : {}) })),
    );
  }
  return arena;
}

const plain = <N>(v: BountyView<N>): unknown => ({ ...v, commits: new Map(v.commits), hasStake: new Set(v.hasStake) });

test("bountyHeadOf is bountyOf with the commits and the stakes read in place: the same content, one lookup, no copy", () => {
  const arena = openArena();
  const engine = arena.engine;
  const full = engine.bountyOf(arena.marketId);
  const head = engine.bountyHeadOf(arena.marketId);
  assert.deepEqual(plain(head), plain(full));
  assert.deepEqual([...head.commits.keys()], [...full.commits.keys()], "the commits come in the same order");
  const key = `1:${arena.account(0)}`;
  assert.deepEqual(head.commits.get(key), full.commits.get(key));
  assert.ok(Object.isFrozen(head.commits.get(key)), "a commit comes back as a frozen copy, as in a full view");
  assert.equal(head.commits.has("1:nobody"), false);
  assert.equal(head.hasStake.has(arena.account(0)), true);
  const seen: string[] = [];
  head.commits.forEach((c, k, m) => {
    assert.equal(m, head.commits);
    seen.push(k);
    assert.equal(c.forecaster, full.commits.get(k)?.forecaster);
  });
  assert.deepEqual(seen, [...full.commits.keys()]);
  assert.equal(head.hasStake.size, full.hasStake.size);
  // It is in place: after an action it shows the new state, where the full view still shows the old one.
  assert.ok(Object.isFrozen(head) && Object.isFrozen(full));
  const before = head.commits.size;
  arena.engine.releaseUnfilled({ marketId: arena.marketId, now: arena.closeAt + 1n, window: 1n, forecaster: arena.account(4) });
  assert.equal(head.commits.size, before);
  assert.equal(head.commits.get(`1:${arena.account(4)}`)?.released, true);
  assert.equal(full.commits.get(`1:${arena.account(4)}`)?.released, false);
});

/** The engine's state and the ledger, whole, for comparing before and after a failed action. */
function stateOf(arena: Arena): unknown {
  const ledger = arena.world.integer.ledger;
  return { bounty: plain(arena.engine.bountyOf(arena.marketId)), accounts: ledger.accounts(), balances: ledger.accounts().map((a) => ledger.balanceOf(a)), held: arena.engine.heldShares(arena.marketId) };
}

/** Runs `act` with a shadow observer that throws when the action's scope closes, which is after the action has changed everything it changes. */
function failsAtTheEnd(arena: Arena, act: () => unknown): void {
  const algebra = arena.world.integer.integerAlgebra!;
  const prior = algebra.onShadow;
  algebra.onShadow = () => {
    throw new Error("observer");
  };
  try {
    assert.throws(act, /observer/);
  } finally {
    algebra.onShadow = prior;
  }
}

test("a commit that fails after it changed the commits and the stakes leaves no commit, no stake and no balance behind, and the same commit works afterwards", () => {
  const arena = new Arena({ b0Wad: toUnits("0.5"), entryFeeWad: toUnits("0.0002"), allowances: equalStepAllowances(toUnits("2000"), 2), identities: 3 });
  const newcomer = arena.account(2);
  const before = stateOf(arena);
  assert.equal(arena.engine.hasStake(arena.marketId, newcomer), false);
  failsAtTheEnd(arena, () =>
    arena.engine.commit({
      marketId: arena.marketId,
      sender: newcomer,
      now: arena.windowStart(1) + 1n,
      window: 1n,
      request: toUnits("10"),
      bandWad: Q13_PARAMS.bandStepWad,
      commitment: arena.engine.commitmentOf(arena.marketId, 1n, newcomer, arena.baselineBefore(1), `0x${"1".padStart(64, "0")}`),
    }),
  );
  assert.deepEqual(stateOf(arena), before);
  assert.equal(arena.engine.hasStake(arena.marketId, newcomer), false);
  arena.playWindow(1, [{ id: 2, request: toUnits("10"), report: arena.baselineBefore(1), band: Q13_PARAMS.bandStepWad }]);
  assert.equal(arena.engine.hasStake(arena.marketId, newcomer), true);
  assert.equal(arena.view().commits.size, 1);
});

test("a reveal and a release that fail after they replaced a stored commit put the stored commit back, and work afterwards", () => {
  const arena = new Arena({ b0Wad: toUnits("0.5"), entryFeeWad: toUnits("0.0002"), allowances: equalStepAllowances(toUnits("2000"), 2), identities: 3 });
  const baseline = arena.baselineBefore(1);
  // Three commits; the first is revealed by hand below (its salt is the arena's first, 1).
  arena.playWindow(1, [0, 1, 2].map((id) => ({ id, request: toUnits("40"), report: baseline + 10n ** 16n, band: bandFor(baseline + 10n ** 16n, baseline), reveal: false })));
  const reveal = () => arena.engine.reveal({ marketId: arena.marketId, now: arena.commitEnd(1) + 1n, window: 1n, forecaster: arena.account(0), reportWad: baseline + 10n ** 16n, salt: `0x${"1".padStart(64, "0")}` });
  const before = stateOf(arena);
  failsAtTheEnd(arena, reveal);
  assert.deepEqual(stateOf(arena), before, "the failed reveal left the commit unrevealed");
  assert.equal(arena.view().commits.get(`1:${arena.account(0)}`)?.revealed, false);
  reveal();
  assert.equal(arena.view().commits.get(`1:${arena.account(0)}`)?.revealed, true, "the same reveal works afterwards");

  const release = () => arena.engine.releaseUnfilled({ marketId: arena.marketId, now: arena.revealEnd(1) + 1n, window: 1n, forecaster: arena.account(1) });
  const mid = stateOf(arena);
  failsAtTheEnd(arena, release);
  assert.deepEqual(stateOf(arena), mid, "the failed release left the commit as it was (and the window it closed on the way open)");
  release();
  assert.equal(arena.view().commits.get(`1:${arena.account(1)}`)?.released, true);
});

test("a ledger restores what a snapshot saw: the balances and the order of the accounts, nested snapshots, and a restorer that is released", () => {
  const algebra = new IntegerAlgebra();
  const ledger = new IntegerShareLedger(algebra);
  ledger.mint("a", 100n);
  ledger.mint("b", 50n);
  const state = () => ledger.accounts().map((account) => `${account}=${ledger.balanceOf(account)}`);
  const start = state();
  const restore = ledger.snapshot();
  ledger.transfer("a", "c", 30n);
  ledger.mint("d", 5n);
  ledger.transfer("b", "a", 50n);
  assert.deepEqual(state(), ["a=120", "b=0", "c=30", "d=5"]);
  restore();
  assert.deepEqual(state(), start, "the balances, and the accounts the ledger did not have, are as they were");
  assert.equal(ledger.has("c"), false);
  assert.equal(ledger.has("a"), true);
  restore();
  assert.deepEqual(state(), start, "a restorer works once");

  const outer = ledger.snapshot();
  ledger.transfer("a", "b", 10n);
  const inner = ledger.snapshot();
  ledger.transfer("a", "e", 20n);
  inner();
  assert.deepEqual(state(), ["a=90", "b=60"], "the inner restorer puts back what came after it only");
  const kept = ledger.snapshot();
  ledger.transfer("b", "f", 1n);
  kept.release?.();
  assert.deepEqual(state(), ["a=90", "b=59", "f=1"], "a released snapshot leaves the changes in place");
  outer();
  assert.deepEqual(state(), start, "the outer restorer undoes the released one's changes too");
  const afterwards = ledger.snapshot();
  ledger.transfer("a", "g", 1n);
  afterwards();
  assert.deepEqual(state(), start);
});

test("a ledger that tracks changes names the accounts written since the last call, once each, in the order they were first written", () => {
  const ledger = new IntegerShareLedger(new IntegerAlgebra());
  ledger.mint("a", 10n);
  ledger.trackChanges();
  assert.deepEqual(ledger.takeChanged(), []);
  ledger.transfer("a", "b", 4n);
  ledger.transfer("b", "a", 1n);
  ledger.mint("c", 2n);
  assert.deepEqual(ledger.takeChanged(), ["a", "b", "c"]);
  assert.deepEqual(ledger.takeChanged(), []);
  const restore = ledger.snapshot();
  ledger.transfer("a", "z", 1n);
  restore();
  assert.deepEqual(ledger.takeChanged(), ["a", "z"], "an account a restored action wrote is named too: a reader compares its balance with the one it knew");
  assert.equal(ledger.has("z"), false);
});

// ------------------------------------------------------------------------------------------------ the model's seams

test("a checked model that checks incrementally cannot keep its observations, which read the bounty in place", () => {
  const algebra = new IntegerAlgebra();
  assert.throws(
    () =>
      new CheckedModel<bigint>({
        engine: undefined as unknown as IntegerBounty,
        ledger: new IntegerShareLedger(algebra),
        env: undefined as never,
        params: Q13_PARAMS,
        algebra,
        checker: "incremental",
        record: true,
      }),
    /in place/,
  );
});

test("the incremental checker is a checker: it is the reference with the steps that read every commit replaced", () => {
  const algebra = new IntegerAlgebra();
  const checker = new IncrementalInvariantChecker<bigint>(algebra, Q13_PARAMS, { commitmentOf: () => "0x" });
  assert.ok(checker instanceof InvariantChecker);
});

test("an arena funded after its checker was built is not read as a transfer: resync takes the balances again, for both checkers", () => {
  for (const checker of ["full", "incremental"] as const) {
    const arena = new Arena({ b0Wad: toUnits("0.5"), entryFeeWad: toUnits("0.0002"), allowances: equalStepAllowances(toUnits("100"), 1), identities: 12, checker });
    arena.playWindow(1, [{ id: 11, request: toUnits("1"), report: arena.baselineBefore(1) }]);
    assert.equal(arena.steps, 3, checker);
  }
});
