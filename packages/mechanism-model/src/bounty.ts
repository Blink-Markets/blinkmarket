// The bounty engine of Mechanism R (spec 4.2.3 to 4.2.9): the nine bounty operations, written once over a number
// algebra and instantiated twice. `IntegerAlgebra` is the contracts' arithmetic (spec 4.0): uint256 values, every
// multiplication-then-division through `mulDiv` with the direction the spec states, every sum and product checked.
// `ExactAlgebra` (exact.ts) evaluates the same formulas on exact rationals. The per-operation shadow check (plan
// section 2.3, invariant I-23) runs inside `IntegerAlgebra.mulDiv`.

import { WAD, Overflow, add256, mul256, sub256, mulDiv as mulDivUint, type Rounding } from "./arith.ts";
import { Rational } from "./rational.ts";
import { BountyRevert, ClockWentBackwards, InsufficientShares, MalformedCommitment, ShadowMismatch } from "./errors.ts";
import type { BountyEvent, Outcome } from "./events.ts";
import { commitmentHash, type CommitmentFields } from "./keccak.ts";
import type { VaultPort } from "./vault-port.ts";

export type Account = string;

// ---------------------------------------------------------------------------------------------------------------
// Rounding sites
// ---------------------------------------------------------------------------------------------------------------

/**
 * Every place the engine divides, with the direction spec 4.0 and 4.2 fix for it. The rules of spec 4.0:
 * (1) what a participant pays in or leaves behind rounds up, (2) what the contract pays out rounds down, (3) what
 * bounds a risk rounds up, (4) the baseline rounds down. A call to `Algebra.mulDiv` names its site and its direction,
 * and the integer algebra refuses a call whose direction differs from this table.
 */
const SITES = {
  escrowRisk: { direction: "Ceil", spec: "4.2.3 escrow requirement, first term; 4.0 rule 3 (bounds a risk)" },
  escrowReserve: { direction: "Ceil", spec: "4.2.3 escrow requirement, second term; 4.0 rule 3 (bounds a risk)" },
  allowanceScale: { direction: "Floor", spec: "4.2.3 addEscrow: floor(B_t (X + a) / X)" },
  deposit: { direction: "Ceil", spec: "4.2.4 step 2; 4.0 rule 1 (paid in)" },
  fee: { direction: "Ceil", spec: "4.2.4 step 3, rule 8; 4.0 rule 1 (paid in)" },
  boundCommit: { direction: "Ceil", spec: "4.2.4 step 6, rule 11; 4.0 rule 3 (bounds a risk)" },
  lockFull: { direction: "Ceil", spec: "4.2.5 effects 3; 4.0 rule 1 (left behind)" },
  boundReveal: { direction: "Ceil", spec: "4.2.5 effects 5; 4.0 rule 3 (bounds a risk)" },
  baseline: { direction: "Floor", spec: "4.2.6 effects 2; 4.0 rule 4" },
  windowGain: { direction: "Floor", spec: "4.2.6 effects 3 (G); 4.0 rule 2 (paid out)" },
  windowLoss: { direction: "Ceil", spec: "4.2.6 effects 3 (L); 4.0 rule 1 (left behind)" },
  closedBound: { direction: "Ceil", spec: "4.2.6 effects 4; 4.0 rule 3 (bounds a risk)" },
  windowMean: { direction: "Floor", spec: "4.2.11 WindowClosed.meanWad; display only, the spec states no direction" },
  lockPartial: { direction: "Ceil", spec: "4.2.7 revealed commit; 4.0 rule 1 (left behind)" },
  forfeit: { direction: "Ceil", spec: "4.2.7 missed commit; 4.0 rule 1 (left behind)" },
  gainClaim: { direction: "Floor", spec: "4.2.9 claimForecast; 4.0 rule 2 (paid out)" },
  guardScale: { direction: "Floor", spec: "4.2.8 solvency guard; 4.0 rule 2 (paid out)" },
  sponsorShare: { direction: "Floor", spec: "4.2.9 claimEscrow; 4.0 rule 2 (paid out)" },
  windowCap: { direction: "Ceil", spec: "4.3 window cap, OQ-16 (b); 4.0 rule 3 (bounds a risk)" },
  certainCostDrag: { direction: "Floor", spec: "4.10 certainCost, first term (A-10: both costs round down)" },
  certainCostFee: { direction: "Floor", spec: "4.10 certainCost, second term (A-10)" },
  contestedCostDrag: { direction: "Floor", spec: "4.10 contestedCost, first term (A-10)" },
  contestedCostFee: { direction: "Floor", spec: "4.10 contestedCost, second term (A-10)" },
  boundReserve: { direction: "Ceil", spec: "4.3 value: reserve; 4.0 rule 3 (bounds a risk)" },
  boundValue: { direction: "Ceil", spec: "4.3 value; 4.0 rule 3 (bounds a risk)" },
} as const satisfies Record<string, { readonly direction: Rounding; readonly spec: string }>;

/** The table cannot be changed at run time: a flipped direction would also flip the check that guards it. */
for (const entry of Object.values(SITES)) Object.freeze(entry);
export const ROUNDING_SITES: Readonly<typeof SITES> = Object.freeze(SITES);

export type RoundingSite = keyof typeof SITES;

// ---------------------------------------------------------------------------------------------------------------
// The number algebra
// ---------------------------------------------------------------------------------------------------------------

/** The arithmetic a bounty engine runs on: a bigint with the contracts' rules, or an exact rational. */
export interface Algebra<N> {
  readonly kind: "integer" | "exact";
  /** An integer input as an `N`; it must be a uint256. */
  int(value: bigint): N;
  /** Checked: an `Overflow` where the contract's arithmetic would revert. */
  add(a: N, b: N): N;
  /** Checked: a result below zero is an `Overflow`. */
  sub(a: N, b: N): N;
  mul(a: N, b: N): N;
  /** a * b / c with the direction of `site`; the integer algebra rounds, the exact algebra does not. */
  mulDiv(a: N, b: N, c: N, direction: Rounding, site: RoundingSite): N;
  cmp(a: N, b: N): -1 | 0 | 1;
  /** The exact value of an `N`. */
  rational(a: N): Rational;
  /**
   * Opens a scope for the bookkeeping of the shadow check (integer algebra only): what is checked inside it is counted
   * and reported only if `endScope(true)` closes it, so a view or a reverted action leaves no trace.
   */
  beginScope?(): void;
  endScope?(keep: boolean): void;
}

/** One rounding operation of the integer engine and the exact value of the same formula (plan section 2.3). */
export interface ShadowRecord {
  readonly site: RoundingSite;
  readonly direction: Rounding;
  readonly numerator: bigint;
  readonly denominator: bigint;
  readonly result: bigint;
  readonly exact: Rational;
}

function checkSite(site: RoundingSite, direction: Rounding): void {
  const declared = ROUNDING_SITES[site].direction;
  if (declared !== direction) throw new ShadowMismatch(`${site} rounds ${declared} (spec ${ROUNDING_SITES[site].spec}), called with ${direction}`);
}

/**
 * The contracts' arithmetic (spec 4.0). With `shadow` on (the default), every `mulDiv` also computes the exact
 * rational value of the same formula on the same integer inputs and asserts the integer result is within one base unit
 * of it, in the direction of the site: the per-operation check of I-23.
 */
export class IntegerAlgebra implements Algebra<bigint> {
  readonly kind = "integer";
  /** How many rounding operations each site has had checked. */
  readonly shadowChecks = new Map<RoundingSite, number>();
  /** Receives every checked operation, when set. */
  onShadow: ((record: ShadowRecord) => void) | undefined;
  private readonly shadow: boolean;
  private readonly scopes: ShadowRecord[][] = [];

  constructor(options: { shadow?: boolean } = {}) {
    this.shadow = options.shadow ?? true;
  }

  int(value: bigint): bigint {
    return add256(value, 0n);
  }
  add(a: bigint, b: bigint): bigint {
    return add256(a, b);
  }
  sub(a: bigint, b: bigint): bigint {
    return sub256(a, b);
  }
  mul(a: bigint, b: bigint): bigint {
    return mul256(a, b);
  }
  mulDiv(a: bigint, b: bigint, c: bigint, direction: Rounding, site: RoundingSite): bigint {
    checkSite(site, direction);
    const result = mulDivUint(a, b, c, direction);
    if (this.shadow) {
      const exact = Rational.of(a * b, c);
      const gap = Rational.of(result).sub(exact); // result - exact
      const ok = direction === "Floor" ? gap.lte(Rational.ZERO) && gap.gt(Rational.of(-1n)) : gap.gte(Rational.ZERO) && gap.lt(Rational.ONE);
      if (!ok) throw new ShadowMismatch(`${site} (${direction}): integer ${result} against exact ${exact.toString()} for ${a} * ${b} / ${c}`);
      this.note({ site, direction, numerator: a * b, denominator: c, result, exact });
    }
    return result;
  }
  beginScope(): void {
    this.scopes.push([]);
  }
  endScope(keep: boolean): void {
    const records = this.scopes.pop();
    if (!records || !keep) return;
    const parent = this.scopes[this.scopes.length - 1];
    if (parent) parent.push(...records);
    else this.flush(records);
  }
  /** Reports the records to the observer first, and counts them only if it took them all, so a throwing observer leaves the counts alone. */
  private flush(records: readonly ShadowRecord[]): void {
    if (this.onShadow) for (const record of records) this.onShadow(record);
    for (const record of records) this.shadowChecks.set(record.site, (this.shadowChecks.get(record.site) ?? 0) + 1);
  }
  private note(record: ShadowRecord): void {
    const scope = this.scopes[this.scopes.length - 1];
    if (scope) scope.push(record);
    else this.flush([record]);
  }
  cmp(a: bigint, b: bigint): -1 | 0 | 1 {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  rational(a: bigint): Rational {
    return Rational.of(a);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Parameters, environment and ports
// ---------------------------------------------------------------------------------------------------------------

/** The generation's parameters (spec 6). The engine has no defaults: the caller states every one. */
export interface BountyParams {
  readonly chainId: bigint;
  /** The address of the bounty contract: it holds every bounty's shares. */
  readonly selfAccount: Account;
  readonly burnAccount: Account;
  readonly treasuryAccount: Account;
  readonly minEntryFeeWad: bigint;
  readonly maxEntryFeeWad: bigint;
  readonly maxWindows: bigint;
  readonly minAllowanceStepBps: bigint;
  readonly minAllowance: bigint;
  readonly maxFundingLead: bigint;
  readonly minEscrowAdd: bigint;
  readonly minCommitDeposit: bigint;
  readonly bandStepWad: bigint;
  readonly reportStepWad: bigint;
  readonly b0MinWad: bigint;
  readonly b0MaxWad: bigint;
  readonly maxAllowance: bigint;
  readonly forecastCommitSeconds: bigint;
  readonly forecastRevealSeconds: bigint;
}

/** What the bounty reads from the market and registry neighbours (spec 4.2.3, 4.2.4, 4.2.8, 4.12). */
export interface BountyEnvironment {
  /** The market exists in this generation and is OPEN (A-3). */
  marketOpen(marketId: bigint): boolean;
  closeAt(marketId: bigint): bigint;
  /** The market's final result, or `undefined` until it is FINAL. */
  finalOutcome(marketId: bigint): Outcome | undefined;
  /** The caller holds the FORECASTER role (A-6). */
  isForecaster(account: Account): boolean;
  vaultBreakerTripped(): boolean;
}

/** An in-memory environment for tests and for the model's own harness; the stylised neighbours (plan 2.7) replace it. */
export class SimpleEnvironment implements BountyEnvironment {
  private readonly markets = new Map<bigint, { closeAt: bigint; open: boolean; outcome: Outcome | undefined }>();
  readonly forecasters = new Set<Account>();
  breakerTripped = false;

  addMarket(marketId: bigint, closeAt: bigint): void {
    this.markets.set(marketId, { closeAt, open: true, outcome: undefined });
  }
  finalize(marketId: bigint, outcome: Outcome): void {
    const market = this.markets.get(marketId);
    if (!market) throw new Error(`no market ${marketId}`);
    market.open = false;
    market.outcome = outcome;
  }
  marketOpen(marketId: bigint): boolean {
    return this.markets.get(marketId)?.open ?? false;
  }
  closeAt(marketId: bigint): bigint {
    const market = this.markets.get(marketId);
    if (!market) throw new Error(`no market ${marketId}`);
    return market.closeAt;
  }
  finalOutcome(marketId: bigint): Outcome | undefined {
    return this.markets.get(marketId)?.outcome;
  }
  isForecaster(account: Account): boolean {
    return this.forecasters.has(account);
  }
  vaultBreakerTripped(): boolean {
    return this.breakerTripped;
  }
}

/**
 * The security bound's two calls into `BlinkMarkets` (spec 4.2.4, 4.2.5, 4.2.6, 4.3). `increase` throws
 * `BountyRevert("SecurityBoundExceeded")` when the bound would break (and is called even with a zero amount, which is
 * still checked). `snapshot` returns a function that restores the sink to this moment, so a reverted action leaves no trace.
 */
export interface BoundSink<N> {
  increase(marketId: bigint, delta: N): void;
  decrease(marketId: bigint, delta: N): void;
  snapshot(): () => void;
}

/**
 * What `Ledger.snapshot` returns: calling it puts the ledger back as it was. A caller that does not restore may call `release`, which
 * tells a ledger that keeps an undo log that the log up to this snapshot is no longer needed (a plain function is a valid restorer too).
 */
export interface Restorer {
  (): void;
  release?: () => void;
}

/** The bounty's share balances: who holds what. `snapshot` lets a reverted action restore it. */
export interface Ledger<N> {
  balanceOf(account: Account): N;
  /** Moves shares, or throws `InsufficientShares` and changes nothing. */
  transfer(from: Account, to: Account, amount: N): void;
  snapshot(): Restorer;
}

/** A simple balance ledger over an algebra, with a `mint` for test set-up. */
export class ShareLedger<N> implements Ledger<N> {
  protected readonly balances = new Map<Account, N>();
  /** The accounts a `mint` or a `transfer` has set since the last `takeChanged`, in the order they were first set (only when tracking). */
  private changed: Set<Account> | undefined;
  /** The undo log of the open snapshots: an account and its balance before the write (`undefined`: it had none). */
  private readonly undo: [Account, N | undefined][] = [];
  private open = 0;
  constructor(protected readonly algebra: Algebra<N>) {}

  balanceOf(account: Account): N {
    return this.balances.get(account) ?? this.algebra.int(0n);
  }
  /** Whether the ledger has an entry for the account (a balance of 0 that was written counts). */
  has(account: Account): boolean {
    return this.balances.has(account);
  }
  mint(account: Account, amount: N): void {
    this.put(account, this.algebra.add(this.balanceOf(account), amount));
  }
  transfer(from: Account, to: Account, amount: N): void {
    const A = this.algebra;
    if (A.cmp(this.balanceOf(from), amount) < 0) throw new InsufficientShares(`${from} holds less than ${A.rational(amount).toString()}`);
    this.put(from, A.sub(this.balanceOf(from), amount));
    this.put(to, A.add(this.balanceOf(to), amount));
  }
  private put(account: Account, balance: N): void {
    if (this.open > 0) this.undo.push([account, this.balances.get(account)]);
    this.balances.set(account, balance);
    this.changed?.add(account);
  }
  /** The sum of every balance. */
  total(): N {
    let sum = this.algebra.int(0n);
    for (const balance of this.balances.values()) sum = this.algebra.add(sum, balance);
    return sum;
  }
  accounts(): Account[] {
    return [...this.balances.keys()];
  }
  /** Starts recording which accounts are written, for a reader that wants the accounts that moved without reading every one. */
  trackChanges(): void {
    this.changed ??= new Set();
  }
  /** The accounts written since the last call, in the order they were first written; the record starts again. */
  takeChanged(): Account[] {
    if (this.changed === undefined) return [];
    const accounts = [...this.changed];
    this.changed.clear();
    return accounts;
  }
  /**
   * A restorer that puts every balance (and the order of the accounts) back as it was now. It costs what the writes after it cost, not
   * the number of accounts: the ledger logs the balance each write replaces. A restorer works once; `release` drops it unused.
   */
  snapshot(): Restorer {
    const mark = this.undo.length;
    this.open++;
    let live = true;
    const close = (): void => {
      live = false;
      if (--this.open === 0) this.undo.length = 0;
    };
    const restore: Restorer = () => {
      if (!live) return;
      for (let i = this.undo.length - 1; i >= mark; i--) {
        const [account, before] = this.undo[i]!;
        if (before === undefined) this.balances.delete(account);
        else this.balances.set(account, before);
      }
      this.undo.length = mark;
      close();
    };
    restore.release = () => {
      if (live) close();
    };
    return restore;
  }
}

/** The integer engine's ledger, which is also a `VaultPort`: shares move and a price is read, nothing else. */
export class IntegerShareLedger extends ShareLedger<bigint> implements VaultPort {
  /** The price of one whole share, as a WAD value. */
  price = WAD;
  constructor(algebra: Algebra<bigint>) {
    super(algebra);
  }
  sharePrice(): bigint {
    return this.price;
  }
  transferShares(from: string, to: string, amount: bigint): void {
    this.transfer(from, to, amount);
  }
}

const NO_BOUND = <N>(): BoundSink<N> => ({ increase: () => {}, decrease: () => {}, snapshot: () => () => {} });

// ---------------------------------------------------------------------------------------------------------------
// Formulas
// ---------------------------------------------------------------------------------------------------------------

export interface Numerators<N> {
  readonly gainNum: N;
  readonly lossNum: N;
}

/**
 * The formulas of spec 4.2 and 4.3 over an algebra, with the direction of every rounding named at the call. The engine
 * uses them, and so do the vectors (round 3 and 5) and later tasks.
 */
export class Formulas<N> {
  readonly zero: N;
  readonly one: N;
  readonly two: N;
  /** W */
  readonly wad: N;
  /** W^2 */
  readonly wad2: N;

  constructor(readonly algebra: Algebra<N>) {
    this.zero = algebra.int(0n);
    this.one = algebra.int(1n);
    this.two = algebra.int(2n);
    this.wad = algebra.int(WAD);
    this.wad2 = algebra.int(WAD * WAD);
  }

  min(a: N, b: N): N {
    return this.algebra.cmp(a, b) <= 0 ? a : b;
  }
  max(a: N, b: N): N {
    return this.algebra.cmp(a, b) >= 0 ? a : b;
  }
  isZero(a: N): boolean {
    return this.algebra.cmp(a, this.zero) === 0;
  }
  absDiff(a: N, b: N): N {
    return this.algebra.cmp(a, b) >= 0 ? this.algebra.sub(a, b) : this.algebra.sub(b, a);
  }

  /** X_min = ceil(B1 * max(b0^2, (W - b0)^2) / W^2) + ceil(2 T B1 / W) (spec 4.2.3). */
  escrowRequirement(b0: N, firstAllowance: N, windowCount: bigint): N {
    const A = this.algebra;
    const worst = this.max(A.mul(b0, b0), A.mul(A.sub(this.wad, b0), A.sub(this.wad, b0)));
    const risk = A.mulDiv(firstAllowance, worst, this.wad2, "Ceil", "escrowRisk");
    const reserve = A.mulDiv(A.int(2n * windowCount), firstAllowance, this.wad, "Ceil", "escrowReserve");
    return A.add(risk, reserve);
  }

  /** The clamped band ends pu = min(W, b + delta) and pd = b - min(b, delta) (spec 4.2.4). */
  bandEnds(b: N, delta: N): { pu: N; pd: N } {
    const A = this.algebra;
    return { pu: this.min(this.wad, A.add(b, delta)), pd: A.sub(b, this.min(b, delta)) };
  }

  /** deposit = max(ceil(x max(Lu, Ld) / W^2), minCommitDeposit) (spec 4.2.4 step 2, OQ-26 (b), OQ-28 (a)). */
  deposit(x: N, b: N, delta: N, minCommitDeposit: N): N {
    const A = this.algebra;
    const { pu, pd } = this.bandEnds(b, delta);
    const lossUp = A.mul(A.sub(pu, b), A.add(pu, b));
    const lossDown = A.mul(A.sub(b, pd), A.sub(A.sub(A.mul(this.two, this.wad), pd), b));
    return this.max(A.mulDiv(x, this.max(lossUp, lossDown), this.wad2, "Ceil", "deposit"), minCommitDeposit);
  }

  /** fee = ceil(phi x / W) (spec 4.2.4 step 3). */
  entryFee(x: N, phi: N): N {
    return this.algebra.mulDiv(phi, x, this.wad, "Ceil", "fee");
  }

  /** gainNum and lossNum of a report p against a baseline b (spec 4.2.5 effects 2); both 0 when p = b. */
  numerators(p: N, b: N): Numerators<N> {
    const A = this.algebra;
    const twoW = A.mul(this.two, this.wad);
    const cmp = A.cmp(p, b);
    if (cmp > 0) return { gainNum: A.mul(A.sub(p, b), A.sub(A.sub(twoW, p), b)), lossNum: A.mul(A.sub(p, b), A.add(p, b)) };
    if (cmp < 0) return { gainNum: A.mul(A.sub(b, p), A.add(p, b)), lossNum: A.mul(A.sub(b, p), A.sub(A.sub(twoW, p), b)) };
    return { gainNum: this.zero, lossNum: this.zero };
  }

  /** cap_t = ceil(2 B_t max(b_t, W - b_t) / W) (spec 4.3, OQ-16 (b)). */
  windowCap(allowance: N, b: N): N {
    const A = this.algebra;
    return A.mulDiv(A.mul(this.two, allowance), this.max(b, A.sub(this.wad, b)), this.wad, "Ceil", "windowCap");
  }

  /** The commit's bound contribution ceil(2 x delta / W) (spec 4.2.4 step 6). */
  commitBound(x: N, delta: N): N {
    return this.algebra.mulDiv(this.algebra.mul(this.two, x), delta, this.wad, "Ceil", "boundCommit");
  }

  /** The revealed commit's bound contribution ceil(2 x |p - b| / W) (spec 4.2.5 effects 5). */
  revealBound(x: N, distance: N): N {
    return this.algebra.mulDiv(this.algebra.mul(this.two, x), distance, this.wad, "Ceil", "boundReveal");
  }

  /** certainCost = floor((B_t - B_next) d^2 / W^2) + floor(phi (B_t + B_next) / W) (spec 4.10). */
  certainCost(allowance: N, nextAllowance: N, drag: N, phi: N): N {
    const A = this.algebra;
    const dragCost = A.mulDiv(A.sub(allowance, nextAllowance), A.mul(drag, drag), this.wad2, "Floor", "certainCostDrag");
    return A.add(dragCost, A.mulDiv(phi, A.add(allowance, nextAllowance), this.wad, "Floor", "certainCostFee"));
  }

  /** contestedCost = floor(B_t d^2 / W^2) + floor(phi B_t / W) (spec 4.10). */
  contestedCost(allowance: N, drag: N, phi: N): N {
    const A = this.algebra;
    const dragCost = A.mulDiv(allowance, A.mul(drag, drag), this.wad2, "Floor", "contestedCostDrag");
    return A.add(dragCost, A.mulDiv(phi, allowance, this.wad, "Floor", "contestedCostFee"));
  }

  /** reserve = ceil(rho max(0, S2 - now S1) / (W YEAR)) in shares (spec 4.3). */
  boundReserve(rho: N, s1: N, s2: N, now: N, year: N): N {
    const A = this.algebra;
    const aged = A.mul(now, s1);
    const open = A.cmp(s2, aged) > 0 ? A.sub(s2, aged) : this.zero;
    return A.mulDiv(rho, open, A.mul(this.wad, year), "Ceil", "boundReserve");
  }

  /** value = ceil((S1 + reserve) price / UNIT) (spec 4.3). */
  boundValue(s1: N, reserve: N, price: N, unit: N): N {
    return this.algebra.mulDiv(this.algebra.add(s1, reserve), price, unit, "Ceil", "boundValue");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------------------------

export interface OpenArgs {
  readonly b0Wad: bigint;
  readonly entryFeeWad: bigint;
  readonly commitStarts: readonly bigint[];
  readonly allowances: readonly bigint[];
  readonly escrow: bigint;
  readonly attributionURI: string;
}

export interface WindowState<N> {
  commitStart: bigint;
  commitEnd: bigint;
  revealEnd: bigint;
  requested: N;
  /** R: the revealed total. */
  revealed: N;
  /** P = sum of x p. */
  weightedReports: N;
  /** H = sum of x |p - b|. */
  deviation: N;
  yesGain: N;
  yesLoss: N;
  noGain: N;
  noLoss: N;
  preRevealBound: N;
  revealedBound: N;
  /** What the window counts toward the bound now: min(cap_t, pre + revealed) before close, closedBound after. */
  countedBound: N;
  commits: bigint;
  reveals: bigint;
  /** Revealed commits with p > b, and with p < b. */
  up: bigint;
  down: bigint;
  closed: boolean;
  /** E, closedBound and the missed count; meaningful once closed. */
  filled: N;
  closedBound: N;
  missed: bigint;
}

export interface CommitState<N> {
  forecaster: Account;
  window: bigint;
  request: N;
  bandWad: bigint;
  commitment: string;
  deposit: N;
  fee: N;
  revealed: boolean;
  /** The effective report (clamped), once revealed. */
  report: N | undefined;
  lockFull: N | undefined;
  released: boolean;
  /** The lock (revealed) or the forfeit (missed), once released. */
  kept: N | undefined;
  claimed: boolean;
}

export interface Settlement<N> {
  outcome: Outcome;
  sponsorRefund: N;
  burned: N;
  /** The claims the sweep waits for (spec 4.2.8). */
  claimsExpected: bigint;
  /** Set when X + F + M + L < G: every gain is scaled by available / gains (spec 4.2.8). */
  guard: { available: N; gains: N } | undefined;
}

export interface BountyState<N> {
  marketId: bigint;
  b0Wad: bigint;
  entryFeeWad: bigint;
  windowCount: bigint;
  commitStarts: readonly bigint[];
  /** B_1 .. B_T. Never changed in place: `addEscrow` replaces the array. */
  allowances: readonly N[];
  attributionURI: string;
  /** X */
  escrow: N;
  escrowOf: Map<Account, N>;
  sponsors: Account[];
  /** F and M */
  fees: N;
  forfeits: N;
  gainsYes: N;
  lossesYes: N;
  gainsNo: N;
  lossesNo: N;
  /** b_1 .. b_{closed + 1}: the baseline at the start of each window, and after the last closed one. */
  baselines: N[];
  windows: WindowState<N>[];
  commits: Map<string, CommitState<N>>;
  closedCount: bigint;
  /** Missed commits not yet released, and all commits not yet released. */
  missedPending: bigint;
  unreleased: bigint;
  hasStake: Set<Account>;
  settlement: Settlement<N> | undefined;
  claimsMade: bigint;
  claimedSponsors: Set<Account>;
  swept: boolean;
  /** Shares that came in (escrow, deposits, fees) and went out for this bounty. Held = inflow - outflow. */
  inflow: N;
  outflow: N;
}

function commitKey(window: bigint, forecaster: Account): string {
  return `${window}:${forecaster}`;
}

/** What `bountyOf` returns: a frozen copy, so that nothing a caller does to it reaches the engine's state. */
export type BountyView<N> = Readonly<Omit<BountyState<N>, "allowances" | "escrowOf" | "sponsors" | "baselines" | "windows" | "commits" | "hasStake" | "claimedSponsors" | "settlement">> & {
  readonly allowances: readonly N[];
  readonly escrowOf: ReadonlyMap<Account, N>;
  readonly sponsors: readonly Account[];
  readonly baselines: readonly N[];
  readonly windows: readonly Readonly<WindowState<N>>[];
  readonly commits: ReadonlyMap<string, Readonly<CommitState<N>>>;
  readonly hasStake: ReadonlySet<Account>;
  readonly claimedSponsors: ReadonlySet<Account>;
  readonly settlement: Readonly<Settlement<N>> | undefined;
};

/**
 * The commits of a bounty read in place, as the `commits` of a `BountyView`: `get` and `has` cost one lookup, and a commit comes back
 * as a frozen copy, as it does in a full view. It is a window onto the bounty's own map, so it shows the state of the moment it is read
 * and is meant to be used before the next action.
 */
class CommitIndex<N> implements ReadonlyMap<string, Readonly<CommitState<N>>> {
  constructor(private readonly live: ReadonlyMap<string, CommitState<N>>) {}
  get size(): number {
    return this.live.size;
  }
  get(key: string): Readonly<CommitState<N>> | undefined {
    const c = this.live.get(key);
    return c && Object.freeze({ ...c });
  }
  has(key: string): boolean {
    return this.live.has(key);
  }
  *entries(): Generator<[string, Readonly<CommitState<N>>], undefined, unknown> {
    for (const [key, c] of this.live) yield [key, Object.freeze({ ...c })];
    return undefined;
  }
  keys(): MapIterator<string> {
    return this.live.keys();
  }
  *values(): Generator<Readonly<CommitState<N>>, undefined, unknown> {
    for (const c of this.live.values()) yield Object.freeze({ ...c });
    return undefined;
  }
  [Symbol.iterator](): Generator<[string, Readonly<CommitState<N>>], undefined, unknown> {
    return this.entries();
  }
  forEach(callback: (value: Readonly<CommitState<N>>, key: string, map: ReadonlyMap<string, Readonly<CommitState<N>>>) => void, thisArg?: unknown): void {
    for (const [key, c] of this.entries()) callback.call(thisArg, c, key, this);
  }
}

/** The accounts with a stake in a bounty, read in place (see `CommitIndex`). */
class StakeIndex implements ReadonlySet<Account> {
  constructor(private readonly live: ReadonlySet<Account>) {}
  get size(): number {
    return this.live.size;
  }
  has(account: Account): boolean {
    return this.live.has(account);
  }
  entries(): SetIterator<[Account, Account]> {
    return this.live.entries();
  }
  keys(): SetIterator<Account> {
    return this.live.keys();
  }
  values(): SetIterator<Account> {
    return this.live.values();
  }
  [Symbol.iterator](): SetIterator<Account> {
    return this.live.values();
  }
  forEach(callback: (value: Account, key: Account, set: ReadonlySet<Account>) => void, thisArg?: unknown): void {
    for (const account of this.live) callback.call(thisArg, account, account, this);
  }
}

/** `head`: the two collections that grow with the number of commits are read in place instead of being copied. */
function viewOf<N>(b: BountyState<N>, head = false): BountyView<N> {
  return Object.freeze({
    ...b,
    allowances: Object.freeze(b.allowances.slice()),
    commitStarts: Object.freeze(b.commitStarts.slice()),
    escrowOf: new Map(b.escrowOf),
    sponsors: Object.freeze(b.sponsors.slice()),
    baselines: Object.freeze(b.baselines.slice()),
    windows: Object.freeze(b.windows.map((w) => Object.freeze({ ...w }))),
    commits: head ? new CommitIndex(b.commits) : new Map([...b.commits].map(([key, c]) => [key, Object.freeze({ ...c })] as const)),
    hasStake: head ? new StakeIndex(b.hasStake) : new Set(b.hasStake),
    claimedSponsors: new Set(b.claimedSponsors),
    settlement: b.settlement && Object.freeze({ ...b.settlement, guard: b.settlement.guard && Object.freeze({ ...b.settlement.guard }) }),
  });
}

/**
 * A copy of a bounty to change. `shared`: the commits and the stakes are not copied but shared with the original, for an action that
 * changes them only through the engine's undo log (`atomic`), so that its cost does not grow with the number of commits.
 */
function cloneBounty<N>(b: BountyState<N>, shared = false): BountyState<N> {
  return {
    ...b,
    // `commitStarts` and `allowances` are frozen and replaced, never changed in place, so a draft shares them.
    escrowOf: new Map(b.escrowOf),
    sponsors: b.sponsors.slice(),
    baselines: b.baselines.slice(),
    windows: b.windows.slice(),
    commits: shared ? b.commits : new Map(b.commits),
    hasStake: shared ? b.hasStake : new Set(b.hasStake),
    claimedSponsors: new Set(b.claimedSponsors),
  };
}

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`model invariant: ${what} is missing`);
  return value;
}

const UINT64_LIMIT = 1n << 64n;

/** Checked uint64 addition for times: the contracts' timestamps are uint64, so an overflow reverts there too. */
function addU64(a: bigint, b: bigint): bigint {
  const sum = a + b;
  if (sum >= UINT64_LIMIT) throw new Overflow(`${a} + ${b} exceeds uint64`);
  return sum;
}
const ZERO_HASH = /^0x0{64}$/;
const COMMITMENT_FORMAT = /^0x[0-9a-fA-F]{64}$/;

// ---------------------------------------------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------------------------------------------

export interface EngineOptions<N> {
  ledger: Ledger<N>;
  bound?: BoundSink<N>;
  /** The commitment function; the default is the keccak256 encoding of spec 4.2.5 and needs address accounts. */
  commitmentFn?: (fields: CommitmentFields) => string;
  /**
   * A clock shared with the other layers (`ModelClock`). The engine moves it to the time of each action before the action's
   * body runs, so a bound that reads it sees the action's time; a reverted action puts it back (`tentative` returns the undo).
   */
  clock?: { tentative(time: bigint): () => void };
}

/**
 * Mechanism R's bounty contract as a model (spec 4.2.3 to 4.2.9). Every action is atomic: it either returns its events
 * or throws a `BountyRevert` (or an arithmetic error) and leaves the bounties, the ledger and the bound sink as they were.
 * The clock is an argument of the actions that need it. State is kept per market.
 */
export class BountyEngine<N> {
  readonly formulas: Formulas<N>;
  protected readonly bounties = new Map<bigint, BountyState<N>>();
  protected readonly ledger: Ledger<N>;
  protected readonly bound: BoundSink<N>;
  protected readonly commitmentFn: (fields: CommitmentFields) => string;
  /** The latest time an accepted action carried; the contracts' clock never goes backwards (H1 of the adversarial review). */
  protected lastNow = 0n;
  /** What an action in flight changed in the shared commits and stakes, so that a failure can put it back (see `atomic`). */
  private readonly commitUndo: [string, CommitState<N> | undefined][] = [];
  private readonly stakeUndo: Account[] = [];
  private readonly sharedClock: { tentative(time: bigint): () => void } | undefined;

  constructor(
    readonly algebra: Algebra<N>,
    readonly params: BountyParams,
    protected readonly env: BountyEnvironment,
    options: EngineOptions<N>,
  ) {
    if (params.bandStepWad < 1n) throw new RangeError("bandStepWad must be at least 1");
    if (params.reportStepWad < 1n) throw new RangeError("reportStepWad must be at least 1");
    if (params.minAllowanceStepBps > 10_000n) throw new RangeError("minAllowanceStepBps must be at most 10,000");
    this.formulas = new Formulas(algebra);
    this.ledger = options.ledger;
    this.bound = options.bound ?? NO_BOUND<N>();
    this.commitmentFn = options.commitmentFn ?? commitmentHash;
    this.sharedClock = options.clock;
  }

  // ------------------------------------------------------------------------------------------ views

  hasBounty(marketId: bigint): boolean {
    return this.bounties.has(marketId);
  }
  /** The bounty's state (spec 4.2.10 `bountyOf`), as a frozen copy. */
  bountyOf(marketId: bigint): BountyView<N> {
    return viewOf(this.stateOf(marketId));
  }
  /**
   * The same view without the copies that grow with the number of commits: its `commits` and `hasStake` read the bounty's own state in
   * place, so they show the state of the moment they are read (use them before the next action) and cost one lookup, not a copy.
   * Everything else is copied and frozen as `bountyOf` does. The invariant checker's incremental path reads a step through it.
   */
  bountyHeadOf(marketId: bigint): BountyView<N> {
    return viewOf(this.stateOf(marketId), true);
  }
  /**
   * The stored fields the Q19 query reads (`manipulationCost`), with no copy: a maker asks it for every drag of a grid, and the copies of
   * `bountyOf` took about a third of that. They are the engine's own state, typed read-only: read them before the next action and keep no
   * reference to them.
   */
  quoteStateOf(marketId: bigint): {
    readonly windows: readonly Readonly<WindowState<N>>[];
    readonly allowances: readonly N[];
    readonly entryFeeWad: bigint;
    readonly sponsors: readonly Account[];
  } {
    return this.stateOf(marketId);
  }
  windowOf(marketId: bigint, window: bigint): Readonly<WindowState<N>> {
    return Object.freeze({ ...need(this.stateOf(marketId).windows[Number(window) - 1], `window ${window}`) });
  }
  commitOf(marketId: bigint, window: bigint, forecaster: Account): Readonly<CommitState<N>> | undefined {
    const c = this.stateOf(marketId).commits.get(commitKey(window, forecaster));
    return c && Object.freeze({ ...c });
  }
  hasStake(marketId: bigint, account: Account): boolean {
    return this.bounties.get(marketId)?.hasStake.has(account) ?? false;
  }
  /** `sponsorsOf` (spec 4.10): the sponsors in the order they first deposited. */
  sponsorsOf(marketId: bigint, offset: number, limit: number): Account[] {
    return this.stateOf(marketId).sponsors.slice(offset, offset + limit);
  }
  /** Shares this bounty still holds: what came in minus what went out. */
  heldShares(marketId: bigint): N {
    const b = this.stateOf(marketId);
    return this.algebra.sub(b.inflow, b.outflow);
  }
  /** The forecast contributions this bounty counts toward `boundShares`: the sum of its windows' counted bounds. */
  boundContribution(marketId: bigint): N {
    return this.stateOf(marketId).windows.reduce((sum, w) => this.algebra.add(sum, w.countedBound), this.formulas.zero);
  }
  /** `baseline` (spec 4.2.10): the baseline after the last window that has closed, or would close if called now. */
  baseline(marketId: bigint, now: bigint): { baselineWad: N; closedWindows: bigint; frozen: boolean } {
    return this.dry(() => {
      const draft = cloneBounty(this.stateOf(marketId));
      const restoreBound = this.bound.snapshot();
      try {
        this.closeDue(draft, marketId, now, []);
      } finally {
        restoreBound();
      }
      const last = need(draft.windows[draft.windows.length - 1], "last window");
      return { baselineWad: need(draft.baselines[draft.baselines.length - 1], "baseline"), closedWindows: draft.closedCount, frozen: now >= last.revealEnd };
    });
  }
  /** `depositFor` (spec 4.2.10): the deposit and fee a commit of this size would pay in `window` at `now`. */
  depositFor(marketId: bigint, window: bigint, request: bigint, bandWad: bigint, now: bigint): { deposit: N; fee: N } {
    return this.dry(() => {
      const b = this.stateOf(marketId);
      const draft = cloneBounty(b);
      const restoreBound = this.bound.snapshot();
      try {
        this.closeDue(draft, marketId, now, []); // b_t is known once every earlier window has closed (A-11)
      } finally {
        restoreBound();
      }
      const baseline = draft.baselines[Number(window) - 1];
      if (baseline === undefined) throw new BountyRevert("WindowNotOpen");
      const A = this.algebra;
      return {
        deposit: this.formulas.deposit(A.int(request), baseline, A.int(bandWad), A.int(this.params.minCommitDeposit)),
        fee: this.formulas.entryFee(A.int(request), A.int(b.entryFeeWad)),
      };
    });
  }
  /** `commitmentOf` (spec 4.2.10). */
  commitmentOf(marketId: bigint, window: bigint, forecaster: Account, reportWad: bigint, salt: string): string {
    return this.commitmentFn({ chainId: this.params.chainId, bounties: this.params.selfAccount, marketId, window, forecaster, reportWad, salt });
  }

  // ------------------------------------------------------------------------------------------ plumbing

  private stateOf(marketId: bigint): BountyState<N> {
    const b = this.bounties.get(marketId);
    if (!b) throw new BountyRevert("NoBounty");
    return b;
  }

  /** A view's arithmetic is not counted by the shadow check: its scope is dropped. */
  private dry<T>(run: () => T): T {
    this.algebra.beginScope?.();
    try {
      return run();
    } finally {
      this.algebra.endScope?.(false);
    }
  }

  /** The clock of an action must not be earlier than the last accepted one (H1). Views never read or move it. */
  private checkClock(now: bigint): void {
    if (now < this.lastNow) throw new ClockWentBackwards(`now ${now} is before the last accepted time ${this.lastNow}`);
  }

  /**
   * Runs an action atomically over a draft of one bounty (or a new one), the ledger and the bound sink. The clock moves
   * to `now` and the shadow checks are counted only when the action succeeds.
   */
  private atomic<T>(marketId: bigint, now: bigint | undefined, body: (draft: BountyState<N>, events: BountyEvent<N>[]) => T, fresh?: () => BountyState<N>): { result: T; events: BountyEvent<N>[] } {
    const current = this.bounties.get(marketId);
    // The draft shares the commits and the stakes with the bounty: the body changes them through `putCommit` and `addStake`, which log what
    // a failure has to put back, so that an action costs what it touches and not the number of commits.
    const draft = current ? cloneBounty(current, true) : fresh ? fresh() : this.stateOf(marketId);
    this.commitUndo.length = 0;
    this.stakeUndo.length = 0;
    const restoreLedger = this.ledger.snapshot();
    const restoreBound = this.bound.snapshot();
    const events: BountyEvent<N>[] = [];
    const restoreClock = now !== undefined ? this.sharedClock?.tentative(now) : undefined;
    this.algebra.beginScope?.();
    let open = true; // the scope is closed exactly once: a failing observer must not pop a parent's scope
    try {
      const result = body(draft, events);
      open = false;
      this.algebra.endScope?.(true); // the observer may throw here, before anything is committed
      this.bounties.set(marketId, draft);
      if (now !== undefined) this.lastNow = now;
      this.commitUndo.length = 0;
      this.stakeUndo.length = 0;
      restoreLedger.release?.();
      return { result, events };
    } catch (error) {
      if (open) this.algebra.endScope?.(false);
      this.rollBack(draft);
      restoreLedger();
      restoreBound();
      restoreClock?.();
      throw error;
    }
  }

  /** Puts the shared commits and stakes back as the failed action found them. */
  private rollBack(draft: BountyState<N>): void {
    for (let i = this.commitUndo.length - 1; i >= 0; i--) {
      const [key, before] = this.commitUndo[i]!;
      if (before === undefined) draft.commits.delete(key);
      else draft.commits.set(key, before);
    }
    for (let i = this.stakeUndo.length - 1; i >= 0; i--) draft.hasStake.delete(this.stakeUndo[i]!);
    this.commitUndo.length = 0;
    this.stakeUndo.length = 0;
  }

  private putCommit(d: BountyState<N>, key: string, commit: CommitState<N>): void {
    this.commitUndo.push([key, d.commits.get(key)]);
    d.commits.set(key, commit);
  }

  private addStake(d: BountyState<N>, account: Account): void {
    if (d.hasStake.has(account)) return;
    d.hasStake.add(account);
    this.stakeUndo.push(account);
  }

  private pull(d: BountyState<N>, from: Account, amount: N): void {
    const A = this.algebra;
    const before = this.ledger.balanceOf(this.params.selfAccount);
    this.ledger.transfer(from, this.params.selfAccount, amount);
    // Exact intake (A-12): the contract's balance must rise by exactly the amount.
    if (A.cmp(A.sub(this.ledger.balanceOf(this.params.selfAccount), before), amount) !== 0) throw new BountyRevert("UnexpectedTransferAmount");
    d.inflow = A.add(d.inflow, amount);
  }

  private push(d: BountyState<N>, to: Account, amount: N): void {
    if (this.formulas.isZero(amount)) return;
    this.ledger.transfer(this.params.selfAccount, to, amount);
    d.outflow = this.algebra.add(d.outflow, amount);
  }

  private window(d: BountyState<N>, t: bigint): WindowState<N> {
    return need(d.windows[Number(t) - 1], `window ${t}`);
  }

  private setWindow(d: BountyState<N>, t: bigint, w: WindowState<N>): void {
    d.windows[Number(t) - 1] = w;
  }

  /** The schedule rules of spec 4.2.3 (strict decrease, the minimum step of OQ-3, the ceiling, the floor of B_1). */
  private allowancesValid(allowances: readonly N[]): boolean {
    const A = this.algebra;
    const first = allowances[0];
    const last = allowances[allowances.length - 1];
    if (first === undefined || last === undefined) return false;
    if (A.cmp(last, this.formulas.zero) <= 0) return false;
    if (A.cmp(first, A.int(this.params.maxAllowance)) > 0) return false;
    const keep = 10_000n - this.params.minAllowanceStepBps;
    for (let i = 0; i + 1 < allowances.length; i++) {
      const current = need(allowances[i], "allowance");
      const next = need(allowances[i + 1], "allowance");
      if (A.cmp(next, current) >= 0) return false;
      // B_{t+1} <= B_t (1 - step / 10,000), written without division so that it has no rounding.
      if (A.cmp(A.mul(next, A.int(10_000n)), A.mul(current, A.int(keep))) > 0) return false;
    }
    return true;
  }

  // ------------------------------------------------------------------------------------------ openBounty, addEscrow

  openBounty(input: { marketId: bigint; sender: Account; now: bigint; args: OpenArgs }): BountyEvent<N>[] {
    const { marketId, sender, now, args } = input;
    const A = this.algebra;
    const p = this.params;
    this.checkClock(now);
    if (!this.env.marketOpen(marketId)) throw new BountyRevert("MarketNotOpen");
    if (this.env.vaultBreakerTripped()) throw new BountyRevert("VaultBreakerTripped");
    if (this.bounties.has(marketId)) throw new BountyRevert("BountyExists");
    // Spec order. Only what reading commitStarts[0] needs comes before FundingClosed: a first start, and a uint64 one.
    const firstStart = args.commitStarts[0];
    if (firstStart === undefined) throw new BountyRevert("InvalidSchedule", "no windows");
    if (firstStart < 0n || firstStart >= UINT64_LIMIT) throw new BountyRevert("InvalidSchedule", "start is not a uint64");
    if (now >= firstStart) throw new BountyRevert("FundingClosed");
    if (firstStart - now > p.maxFundingLead) throw new BountyRevert("InvalidSchedule", "funding lead");
    const T = BigInt(args.commitStarts.length);
    if (T > p.maxWindows || BigInt(args.allowances.length) !== T) throw new BountyRevert("InvalidSchedule", "window count");
    if (args.commitStarts.some((s) => s < 0n || s >= UINT64_LIMIT)) throw new BountyRevert("InvalidSchedule", "start is not a uint64");
    const span = addU64(p.forecastCommitSeconds, p.forecastRevealSeconds);
    for (let i = 0; i + 1 < args.commitStarts.length; i++)
      if (need(args.commitStarts[i + 1], "start") < addU64(need(args.commitStarts[i], "start"), span)) throw new BountyRevert("InvalidSchedule", "windows overlap");
    if (addU64(need(args.commitStarts[args.commitStarts.length - 1], "last start"), span) > this.env.closeAt(marketId)) throw new BountyRevert("InvalidSchedule", "last window ends after closeAt");
    if (args.allowances.some((a) => a < 0n || a >= 1n << 256n)) throw new BountyRevert("InvalidAllowance");
    const allowances = args.allowances.map((a) => A.int(a));
    if (!this.allowancesValid(allowances)) throw new BountyRevert("InvalidAllowance", "schedule");
    if (A.cmp(need(allowances[0], "B_1"), A.int(p.minAllowance)) < 0) throw new BountyRevert("InvalidAllowance", "below minAllowance");
    if (args.b0Wad < p.b0MinWad || args.b0Wad > p.b0MaxWad) throw new BountyRevert("InvalidBaseline");
    if (args.entryFeeWad < p.minEntryFeeWad || args.entryFeeWad > p.maxEntryFeeWad) throw new BountyRevert("InvalidEntryFee");
    if (args.escrow < 0n || args.escrow >= 1n << 256n) throw new BountyRevert("InsufficientEscrow");
    const escrow = A.int(args.escrow);
    const b0 = A.int(args.b0Wad);

    const zero = this.formulas.zero;
    const fresh = (): BountyState<N> => ({
      marketId,
      b0Wad: args.b0Wad,
      entryFeeWad: args.entryFeeWad,
      windowCount: T,
      commitStarts: Object.freeze(args.commitStarts.slice()),
      allowances: Object.freeze(allowances),
      attributionURI: args.attributionURI,
      escrow,
      escrowOf: new Map([[sender, escrow]]),
      sponsors: [sender],
      fees: zero,
      forfeits: zero,
      gainsYes: zero,
      lossesYes: zero,
      gainsNo: zero,
      lossesNo: zero,
      baselines: [b0],
      windows: args.commitStarts.map((start) => ({
        commitStart: start,
        commitEnd: addU64(start, p.forecastCommitSeconds),
        revealEnd: addU64(start, span),
        requested: zero,
        revealed: zero,
        weightedReports: zero,
        deviation: zero,
        yesGain: zero,
        yesLoss: zero,
        noGain: zero,
        noLoss: zero,
        preRevealBound: zero,
        revealedBound: zero,
        countedBound: zero,
        commits: 0n,
        reveals: 0n,
        up: 0n,
        down: 0n,
        closed: false,
        filled: zero,
        closedBound: zero,
        missed: 0n,
      })),
      commits: new Map(),
      closedCount: 0n,
      missedPending: 0n,
      unreleased: 0n,
      hasStake: new Set([sender]),
      settlement: undefined,
      claimsMade: 0n,
      claimedSponsors: new Set(),
      swept: false,
      inflow: zero,
      outflow: zero,
    });
    return this.atomic(
      marketId,
      now,
      (d, events) => {
        // The last precondition; inside the atomic scope, so that its roundings are not counted when it refuses.
        if (A.cmp(escrow, this.formulas.escrowRequirement(b0, need(allowances[0], "B_1"), T)) < 0) throw new BountyRevert("InsufficientEscrow");
        this.pull(d, sender, escrow);
        events.push({ name: "BountyOpened", marketId, sponsor: sender, b0Wad: args.b0Wad, entryFeeWad: args.entryFeeWad, commitStarts: d.commitStarts.slice(), allowances: d.allowances.slice(), escrow, attributionURI: args.attributionURI });
      },
      fresh,
    ).events;
  }

  addEscrow(input: { marketId: bigint; sender: Account; now: bigint; amount: bigint }): BountyEvent<N>[] {
    const { marketId, sender, now } = input;
    const A = this.algebra;
    this.checkClock(now);
    const b = this.stateOf(marketId);
    if (now >= need(b.commitStarts[0], "commitStarts[0]")) throw new BountyRevert("FundingClosed");
    if (this.env.vaultBreakerTripped()) throw new BountyRevert("VaultBreakerTripped");
    if (input.amount < this.params.minEscrowAdd || input.amount <= 0n) throw new BountyRevert("InvalidAmount");
    const amount = A.int(input.amount);
    return this.atomic(marketId, now, (d, events) => {
      const newEscrow = A.add(d.escrow, amount);
      // Each allowance becomes floor(B_t (X + a) / X); the scaled schedule and the escrow requirement are checked again.
      const scaled = d.allowances.map((allowance) => A.mulDiv(allowance, newEscrow, d.escrow, "Floor", "allowanceScale"));
      if (!this.allowancesValid(scaled)) throw new BountyRevert("InvalidAllowance", "scaled schedule");
      if (A.cmp(need(scaled[0], "B_1"), A.int(this.params.minAllowance)) < 0) throw new BountyRevert("InvalidAllowance", "below minAllowance");
      if (A.cmp(newEscrow, this.formulas.escrowRequirement(A.int(d.b0Wad), need(scaled[0], "B_1"), d.windowCount)) < 0) throw new BountyRevert("InsufficientEscrow");
      this.pull(d, sender, amount);
      d.allowances = Object.freeze(scaled);
      d.escrow = newEscrow;
      d.escrowOf.set(sender, A.add(d.escrowOf.get(sender) ?? this.formulas.zero, amount));
      if (!d.sponsors.includes(sender)) d.sponsors.push(sender);
      this.addStake(d, sender);
      events.push({ name: "EscrowAdded", marketId, sponsor: sender, amount, escrow: newEscrow, allowances: scaled.slice() });
    }).events;
  }

  // ------------------------------------------------------------------------------------------ commit

  commit(input: { marketId: bigint; sender: Account; now: bigint; window: bigint; request: bigint; bandWad: bigint; commitment: string }): BountyEvent<N>[] {
    const { marketId, sender, now, window: t, request, bandWad, commitment } = input;
    const A = this.algebra;
    const f = this.formulas;
    this.checkClock(now);
    const b = this.stateOf(marketId);
    if (!this.env.isForecaster(sender)) throw new BountyRevert("NotForecaster");
    const w0 = t >= 1n && t <= b.windowCount ? this.window(b, t) : undefined;
    // A closed window takes no commit: the clock check makes it unreachable, and this stands behind it.
    if (!w0 || w0.closed || now < w0.commitStart || now >= w0.commitEnd) throw new BountyRevert("WindowNotOpen");
    if (b.commits.has(commitKey(t, sender))) throw new BountyRevert("AlreadyCommitted");
    if (request <= 0n || request >= 1n << 256n || A.cmp(A.int(request), need(b.allowances[Number(t) - 1], "B_t")) > 0) throw new BountyRevert("InvalidRequest");
    if (bandWad <= 0n || bandWad > WAD || bandWad % this.params.bandStepWad !== 0n) throw new BountyRevert("InvalidBand");
    if (!COMMITMENT_FORMAT.test(commitment)) throw new MalformedCommitment(`not 32 bytes of hex: ${commitment}`);
    const stored = commitment.toLowerCase();
    if (ZERO_HASH.test(stored)) throw new BountyRevert("ZeroCommitment");
    return this.atomic(marketId, now, (d, events) => {
      // A-11: close every due window before t, so that b_t is known.
      this.closeDue(d, marketId, now, events);
      const baseline = need(d.baselines[Number(t) - 1], `b_${t}`);
      const x = A.int(request);
      const delta = A.int(bandWad);
      const deposit = f.deposit(x, baseline, delta, A.int(this.params.minCommitDeposit));
      const fee = f.entryFee(x, A.int(d.entryFeeWad));
      // The bound: the window counts min(cap_t, pre + revealed); the sink is told the rise and checks it, even when it is 0.
      const w = this.window(d, t);
      const pre = A.add(w.preRevealBound, f.commitBound(x, delta));
      const counted = f.min(f.windowCap(need(d.allowances[Number(t) - 1], "B_t"), baseline), A.add(pre, w.revealedBound));
      this.bound.increase(marketId, A.sub(counted, w.countedBound));
      this.pull(d, sender, A.add(deposit, fee));
      d.fees = A.add(d.fees, fee);
      this.putCommit(d, commitKey(t, sender), { forecaster: sender, window: t, request: x, bandWad, commitment: stored, deposit, fee, revealed: false, report: undefined, lockFull: undefined, released: false, kept: undefined, claimed: false });
      this.setWindow(d, t, { ...w, requested: A.add(w.requested, x), preRevealBound: pre, countedBound: counted, commits: w.commits + 1n });
      d.unreleased += 1n;
      this.addStake(d, sender);
      events.push({ name: "ForecastCommitted", marketId, window: t, forecaster: sender, request: x, bandWad, commitment: stored, deposit, fee });
    }).events;
  }

  // ------------------------------------------------------------------------------------------ reveal

  reveal(input: { marketId: bigint; now: bigint; window: bigint; forecaster: Account; reportWad: bigint; salt: string }): BountyEvent<N>[] {
    const { marketId, now, window: t, forecaster, reportWad, salt } = input;
    const A = this.algebra;
    const f = this.formulas;
    this.checkClock(now);
    const b = this.stateOf(marketId);
    const w0 = t >= 1n && t <= b.windowCount ? this.window(b, t) : undefined;
    // A closed window takes no reveal: the clock check makes it unreachable, and this stands behind it.
    if (!w0 || w0.closed || now < w0.commitEnd || now >= w0.revealEnd) throw new BountyRevert("NotRevealPhase");
    const c = b.commits.get(commitKey(t, forecaster));
    if (!c) throw new BountyRevert("NoCommit");
    if (c.revealed) throw new BountyRevert("AlreadyRevealed");
    if (reportWad < 0n || reportWad > WAD || reportWad % this.params.reportStepWad !== 0n) throw new BountyRevert("InvalidReport");
    if (this.commitmentOf(marketId, t, forecaster, reportWad, salt).toLowerCase() !== c.commitment) throw new BountyRevert("BadPreimage");
    return this.atomic(marketId, now, (d, events) => {
      const w = this.window(d, t);
      const baseline = need(d.baselines[Number(t) - 1], `b_${t}`);
      const x = c.request;
      const { pu, pd } = f.bandEnds(baseline, A.int(c.bandWad));
      // Clamp (rule 4): p = min(max(report, pd), pu).
      const p = f.min(f.max(A.int(reportWad), pd), pu);
      const { gainNum, lossNum } = f.numerators(p, baseline);
      const lockFull = A.mulDiv(x, lossNum, f.wad2, "Ceil", "lockFull");
      const refund = A.sub(c.deposit, lockFull); // never negative: lossNum <= max(Lu, Ld), because p lies inside the band
      const distance = f.absDiff(p, baseline);
      const cmp = A.cmp(p, baseline);
      const next: WindowState<N> = { ...w };
      next.revealed = A.add(w.revealed, x);
      next.weightedReports = A.add(w.weightedReports, A.mul(x, p));
      next.deviation = A.add(w.deviation, A.mul(x, distance));
      if (cmp > 0) {
        next.yesGain = A.add(w.yesGain, A.mul(x, gainNum));
        next.noLoss = A.add(w.noLoss, A.mul(x, lossNum));
        next.up = w.up + 1n;
      } else if (cmp < 0) {
        next.noGain = A.add(w.noGain, A.mul(x, gainNum));
        next.yesLoss = A.add(w.yesLoss, A.mul(x, lossNum));
        next.down = w.down + 1n;
      }
      next.reveals = w.reveals + 1n;
      // The bound: replace c = ceil(2 x delta / W) with r = ceil(2 x |p - b| / W); the counted amount cannot rise.
      next.preRevealBound = A.sub(w.preRevealBound, f.commitBound(x, A.int(c.bandWad)));
      next.revealedBound = A.add(w.revealedBound, f.revealBound(x, distance));
      next.countedBound = f.min(f.windowCap(need(d.allowances[Number(t) - 1], "B_t"), baseline), A.add(next.preRevealBound, next.revealedBound));
      this.bound.decrease(marketId, A.sub(w.countedBound, next.countedBound));
      this.setWindow(d, t, next);
      this.putCommit(d, commitKey(t, forecaster), { ...c, revealed: true, report: p, lockFull });
      this.push(d, forecaster, refund);
      events.push({ name: "ForecastRevealed", marketId, window: t, forecaster, reportWad, effectiveReportWad: p, lockFull, refund });
    }).events;
  }

  // ------------------------------------------------------------------------------------------ closeWindow

  closeWindow(input: { marketId: bigint; now: bigint; window: bigint }): BountyEvent<N>[] {
    const { marketId, now, window: t } = input;
    this.checkClock(now);
    const b = this.stateOf(marketId);
    if (t < 1n || t > b.windowCount) throw new BountyRevert("WindowsOutOfOrder");
    if (this.window(b, t).closed) throw new BountyRevert("AlreadyClosed");
    if (t !== b.closedCount + 1n) throw new BountyRevert("WindowsOutOfOrder");
    if (now < this.window(b, t).revealEnd) throw new BountyRevert("WindowNotOver");
    return this.atomic(marketId, now, (d, events) => this.closeOne(d, marketId, t, events)).events;
  }

  /** Closes every window whose reveal phase has ended, in order (A-11). */
  private closeDue(d: BountyState<N>, marketId: bigint, now: bigint, events: BountyEvent<N>[]): void {
    for (;;) {
      const t = d.closedCount + 1n;
      if (t > d.windowCount || now < this.window(d, t).revealEnd) return;
      this.closeOne(d, marketId, t, events);
    }
  }

  private closeOne(d: BountyState<N>, marketId: bigint, t: bigint, events: BountyEvent<N>[]): void {
    const A = this.algebra;
    const f = this.formulas;
    const w = this.window(d, t);
    const B = need(d.allowances[Number(t) - 1], "B_t");
    const b = need(d.baselines[Number(t) - 1], `b_${t}`);
    const E = f.min(w.revealed, B); // the fill
    let next: N;
    if (f.isZero(w.revealed)) next = b; // rule 5: no reveal, no move
    else if (A.cmp(w.revealed, B) <= 0) next = A.mulDiv(A.add(A.mul(A.sub(B, w.revealed), b), w.weightedReports), f.one, B, "Floor", "baseline");
    else next = A.mulDiv(w.weightedReports, f.one, w.revealed, "Floor", "baseline");
    const closed: WindowState<N> = { ...w, closed: true, filled: E, missed: w.commits - w.reveals };
    let mean = f.zero;
    if (!f.isZero(w.revealed)) {
      // The sums are scaled by E / R with one rounding each (E / R = 1 when R <= B).
      const scale = A.mul(w.revealed, f.wad2);
      d.gainsYes = A.add(d.gainsYes, A.mulDiv(w.yesGain, E, scale, "Floor", "windowGain"));
      d.lossesYes = A.add(d.lossesYes, A.mulDiv(w.yesLoss, E, scale, "Ceil", "windowLoss"));
      d.gainsNo = A.add(d.gainsNo, A.mulDiv(w.noGain, E, scale, "Floor", "windowGain"));
      d.lossesNo = A.add(d.lossesNo, A.mulDiv(w.noLoss, E, scale, "Ceil", "windowLoss"));
      closed.closedBound = A.mulDiv(A.mul(f.two, w.deviation), E, A.mul(w.revealed, f.wad), "Ceil", "closedBound");
      mean = A.mulDiv(w.weightedReports, f.one, w.revealed, "Floor", "windowMean");
    }
    // closedBound never exceeds what the window counted: it replaces the counted amount.
    this.bound.decrease(marketId, A.sub(w.countedBound, closed.closedBound));
    closed.countedBound = closed.closedBound;
    this.setWindow(d, t, closed);
    d.missedPending += closed.missed;
    d.baselines.push(next);
    d.closedCount = t;
    events.push({ name: "WindowClosed", marketId, window: t, requested: w.requested, revealed: w.revealed, filled: E, meanWad: mean, baselineBeforeWad: b, baselineAfterWad: next, missed: closed.missed });
  }

  // ------------------------------------------------------------------------------------------ releaseUnfilled

  releaseUnfilled(input: { marketId: bigint; now: bigint; window: bigint; forecaster: Account }): BountyEvent<N>[] {
    const { marketId, now, window: t, forecaster } = input;
    const A = this.algebra;
    const f = this.formulas;
    this.checkClock(now);
    const b = this.stateOf(marketId);
    if (t < 1n || t > b.windowCount) throw new BountyRevert("NoCommit");
    return this.atomic(marketId, now, (d, events) => {
      this.closeDue(d, marketId, now, events); // a due window is closed first
      if (!this.window(d, t).closed) throw new BountyRevert("WindowNotOver");
      const c = d.commits.get(commitKey(t, forecaster));
      if (!c) throw new BountyRevert("NoCommit");
      if (c.released) throw new BountyRevert("AlreadyReleased");
      const w = this.window(d, t);
      const B = need(d.allowances[Number(t) - 1], "B_t");
      let refund: N;
      let kept: N;
      if (c.revealed) {
        const baseline = need(d.baselines[Number(t) - 1], `b_${t}`);
        const report = need(c.report, "report");
        const lockFull = need(c.lockFull, "lockFull");
        if (A.cmp(w.revealed, B) <= 0) kept = lockFull;
        else kept = A.mulDiv(A.mul(c.request, f.numerators(report, baseline).lossNum), B, A.mul(w.revealed, f.wad2), "Ceil", "lockPartial");
        refund = A.sub(lockFull, kept);
      } else {
        // OQ-6 (a): charged as if only this commit had revealed, never below minCommitDeposit (OQ-26 (b)).
        const alone = A.add(w.revealed, c.request);
        kept = A.cmp(alone, B) <= 0 ? c.deposit : A.mulDiv(c.deposit, B, alone, "Ceil", "forfeit");
        kept = f.max(kept, A.int(this.params.minCommitDeposit));
        refund = A.sub(c.deposit, kept);
        d.forfeits = A.add(d.forfeits, kept);
        d.missedPending -= 1n;
      }
      this.putCommit(d, commitKey(t, forecaster), { ...c, released: true, kept });
      d.unreleased -= 1n;
      this.push(d, forecaster, refund);
      events.push({ name: "UnfilledReleased", marketId, window: t, forecaster, revealed: c.revealed, refund, kept });
    }).events;
  }

  // ------------------------------------------------------------------------------------------ settle

  settle(input: { marketId: bigint; now: bigint }): BountyEvent<N>[] {
    const { marketId, now } = input;
    const A = this.algebra;
    const f = this.formulas;
    this.checkClock(now);
    const b = this.stateOf(marketId);
    const outcome = this.env.finalOutcome(marketId);
    if (outcome === undefined) throw new BountyRevert("MarketNotFinal");
    if (b.settlement) throw new BountyRevert("AlreadySettled");
    return this.atomic(marketId, now, (d, events) => {
      this.closeDue(d, marketId, now, events);
      if (d.closedCount !== d.windowCount) throw new BountyRevert("WindowNotOver", "a window is still open at FINAL (A-4)");
      if (d.missedPending !== 0n) throw new BountyRevert("MissedNotReleased");
      const sponsors = BigInt(d.sponsors.length);
      let settlement: Settlement<N>;
      if (outcome === "INVALID") {
        // Rule 10: sponsors get X back, the fees go to the treasury, nothing is burned; forfeits are refunded at claim (OQ-7 (a)).
        const revealedNonFlat = d.windows.reduce((n, w) => n + w.up + w.down, 0n);
        const missed = d.windows.reduce((n, w) => n + w.missed, 0n);
        settlement = { outcome, sponsorRefund: d.escrow, burned: f.zero, claimsExpected: revealedNonFlat + missed + sponsors, guard: undefined };
        this.push(d, this.params.treasuryAccount, d.fees);
        events.push({ name: "BountySettled", marketId, outcome, gains: f.zero, losses: f.zero, fees: d.fees, forfeits: d.forfeits, sponsorRefund: d.escrow, burned: f.zero });
      } else {
        const gains = outcome === "YES" ? d.gainsYes : d.gainsNo;
        const losses = outcome === "YES" ? d.lossesYes : d.lossesNo;
        const winners = d.windows.reduce((n, w) => n + (outcome === "YES" ? w.up : w.down), 0n);
        const available = A.add(A.add(A.add(d.escrow, d.fees), d.forfeits), losses);
        if (A.cmp(available, gains) < 0) {
          // The solvency guard (A-7): every gain is scaled by available / gains; the sponsors and the burn get nothing.
          settlement = { outcome, sponsorRefund: f.zero, burned: f.zero, claimsExpected: winners + sponsors, guard: { available, gains } };
          events.push({ name: "SolvencyGuardTriggered", marketId, available, gains });
          events.push({ name: "BountySettled", marketId, outcome, gains, losses, fees: d.fees, forfeits: d.forfeits, sponsorRefund: f.zero, burned: f.zero });
        } else {
          const remaining = A.sub(available, gains);
          const sponsorRefund = f.min(d.escrow, remaining);
          const burned = A.sub(remaining, sponsorRefund);
          settlement = { outcome, sponsorRefund, burned, claimsExpected: winners + sponsors, guard: undefined };
          this.push(d, this.params.burnAccount, burned);
          events.push({ name: "BountySettled", marketId, outcome, gains, losses, fees: d.fees, forfeits: d.forfeits, sponsorRefund, burned });
        }
      }
      d.settlement = settlement;
    }).events;
  }

  // ------------------------------------------------------------------------------------------ claims, sweep

  claimForecast(input: { marketId: bigint; window: bigint; forecaster: Account }): BountyEvent<N>[] {
    const { marketId, window: t, forecaster } = input;
    const A = this.algebra;
    const f = this.formulas;
    const b = this.stateOf(marketId);
    const s = b.settlement;
    if (!s) throw new BountyRevert("NotSettled");
    const c = b.commits.get(commitKey(t, forecaster));
    if (!c) throw new BountyRevert("NoCommit");
    if (!c.released) throw new BountyRevert("NotReleased");
    if (c.claimed) throw new BountyRevert("AlreadyClaimed");
    const kept = need(c.kept, "kept");
    // The amount is computed inside the atomic scope: its roundings count only when the claim goes through.
    const amountOf = (): N => {
      let amount: N;
      if (s.outcome === "INVALID") {
        // A revealed commit with p != b gets its lock back, a missed one its forfeit; a flat report has no lock.
        const owed = c.revealed ? A.cmp(need(c.report, "report"), need(b.baselines[Number(t) - 1], "b")) !== 0 : true;
        if (!owed) throw new BountyRevert("NothingToClaim");
        amount = kept;
      } else {
        if (!c.revealed) throw new BountyRevert("NothingToClaim");
        const baseline = need(b.baselines[Number(t) - 1], `b_${t}`);
        const report = need(c.report, "report");
        const cmp = A.cmp(report, baseline);
        const wins = s.outcome === "YES" ? cmp > 0 : cmp < 0;
        if (!wins) throw new BountyRevert("NothingToClaim");
        const w = this.window(b, t);
        const B = need(b.allowances[Number(t) - 1], "B_t");
        const { gainNum } = f.numerators(report, baseline);
        let gain =
          A.cmp(w.revealed, B) <= 0
            ? A.mulDiv(c.request, gainNum, f.wad2, "Floor", "gainClaim")
            : A.mulDiv(A.mul(c.request, gainNum), B, A.mul(w.revealed, f.wad2), "Floor", "gainClaim");
        if (s.guard) gain = A.mulDiv(gain, s.guard.available, s.guard.gains, "Floor", "guardScale");
        amount = A.add(kept, gain);
      }
      return amount;
    };
    return this.atomic(marketId, undefined, (d, events) => {
      const amount = amountOf();
      this.putCommit(d, commitKey(t, forecaster), { ...c, claimed: true });
      d.claimsMade += 1n;
      this.push(d, forecaster, amount);
      events.push({ name: "ForecastClaimed", marketId, window: t, forecaster, amount });
    }).events;
  }

  claimEscrow(input: { marketId: bigint; sponsor: Account }): BountyEvent<N>[] {
    const { marketId, sponsor } = input;
    const A = this.algebra;
    const b = this.stateOf(marketId);
    const s = b.settlement;
    if (!s) throw new BountyRevert("NotSettled");
    const share = b.escrowOf.get(sponsor);
    if (share === undefined) throw new BountyRevert("NothingToClaim");
    if (b.claimedSponsors.has(sponsor)) throw new BountyRevert("AlreadyClaimed");
    return this.atomic(marketId, undefined, (d, events) => {
      const amount = s.outcome === "INVALID" ? share : A.mulDiv(s.sponsorRefund, share, b.escrow, "Floor", "sponsorShare");
      d.claimedSponsors.add(sponsor);
      d.claimsMade += 1n; // counts even when the share rounds down to 0
      this.push(d, sponsor, amount);
      events.push({ name: "SponsorClaimed", marketId, sponsor, amount });
    }).events;
  }

  sweepResidue(input: { marketId: bigint }): BountyEvent<N>[] {
    const { marketId } = input;
    const b = this.stateOf(marketId);
    const s = b.settlement;
    if (!s) throw new BountyRevert("NotSettled");
    if (b.swept) throw new BountyRevert("ResidueNotReady", "already swept"); // the spec is silent: a second sweep is refused, not repeated
    if (b.unreleased !== 0n || b.claimsMade !== s.claimsExpected) throw new BountyRevert("ResidueNotReady");
    return this.atomic(marketId, undefined, (d, events) => {
      const residue = this.algebra.sub(d.inflow, d.outflow);
      d.swept = true;
      this.push(d, this.params.burnAccount, residue);
      events.push({ name: "ResidueBurned", marketId, amount: residue });
    }).events;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Actions as data
// ---------------------------------------------------------------------------------------------------------------

/** One bounty action as data, so the same list can run through the integer and the exact engine. */
export type BountyAction =
  | { type: "openBounty"; marketId: bigint; sender: Account; now: bigint; args: OpenArgs }
  | { type: "addEscrow"; marketId: bigint; sender: Account; now: bigint; amount: bigint }
  | { type: "commit"; marketId: bigint; sender: Account; now: bigint; window: bigint; request: bigint; bandWad: bigint; commitment: string }
  | { type: "reveal"; marketId: bigint; now: bigint; window: bigint; forecaster: Account; reportWad: bigint; salt: string }
  | { type: "closeWindow"; marketId: bigint; now: bigint; window: bigint }
  | { type: "releaseUnfilled"; marketId: bigint; now: bigint; window: bigint; forecaster: Account }
  | { type: "settle"; marketId: bigint; now: bigint }
  | { type: "claim"; marketId: bigint; window: bigint; forecaster: Account }
  | { type: "claimEscrow"; marketId: bigint; sponsor: Account }
  | { type: "sweep"; marketId: bigint };

/** Runs one action on an engine and returns its events; a revert is thrown as a `BountyRevert`. */
export function applyAction<N>(engine: BountyEngine<N>, action: BountyAction): BountyEvent<N>[] {
  switch (action.type) {
    case "openBounty":
      return engine.openBounty(action);
    case "addEscrow":
      return engine.addEscrow(action);
    case "commit":
      return engine.commit(action);
    case "reveal":
      return engine.reveal(action);
    case "closeWindow":
      return engine.closeWindow(action);
    case "releaseUnfilled":
      return engine.releaseUnfilled(action);
    case "settle":
      return engine.settle(action);
    case "claim":
      return engine.claimForecast(action);
    case "claimEscrow":
      return engine.claimEscrow(action);
    case "sweep":
      return engine.sweepResidue(action);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The integer engine
// ---------------------------------------------------------------------------------------------------------------

/** The integer engine: the contracts' arithmetic with the shadow check on every rounding. */
export class IntegerBounty extends BountyEngine<bigint> {
  readonly integerAlgebra: IntegerAlgebra;

  constructor(params: BountyParams, env: BountyEnvironment, options: Omit<EngineOptions<bigint>, "ledger"> & { ledger: Ledger<bigint>; algebra?: IntegerAlgebra }) {
    const algebra = options.algebra ?? new IntegerAlgebra();
    super(algebra, params, env, options);
    this.integerAlgebra = algebra;
  }
}

