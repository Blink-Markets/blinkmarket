// Q13 harness: the pre-registered verdict function (plan sections 1.2 to 1.4).
// Every verdict is computed here from the numbers in criteria.json. A strategy returns profits and nothing else:
// no threshold is written into a strategy file. Exact cells use exact fractions; sampled cells use batch means.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  oneSidedBounds,
  perLookAlpha,
  projectedHalfWidth,
  sampleStandardDeviation,
} from "./stats.ts";

// ---- Exact fractions ----

// A rational number with a positive denominator, in lowest terms. Amounts of shares are passed in one consistent unit
// (whole shares, or base units); only ratios and comparisons matter, so the unit never enters.
export interface Fraction {
  readonly num: bigint;
  readonly den: bigint;
}

export type Amount = Fraction | bigint | string;

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

export function fraction(num: bigint, den: bigint = 1n): Fraction {
  if (den === 0n) throw new RangeError("a fraction needs a non-zero denominator");
  const sign = den < 0n ? -1n : 1n;
  const g = gcd(num, den) || 1n;
  return { num: (sign * num) / g, den: (sign * den) / g };
}

// An exact decimal such as "0.72", "-1" or "48.00" (no exponent).
export function decimal(text: string): Fraction {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match) throw new RangeError(`not a decimal number: ${JSON.stringify(text)}`);
  const [, minus, whole, part = ""] = match;
  const num = BigInt(whole! + part) * (minus === "-" ? -1n : 1n);
  return fraction(num, 10n ** BigInt(part.length));
}

export function amount(value: Amount): Fraction {
  if (typeof value === "bigint") return fraction(value);
  if (typeof value === "string") return decimal(value);
  return fraction(value.num, value.den);
}

const compare = (a: Fraction, b: Fraction): number => {
  const left = a.num * b.den;
  const right = b.num * a.den;
  return left < right ? -1 : left > right ? 1 : 0;
};
const add = (a: Fraction, b: Fraction): Fraction => fraction(a.num * b.den + b.num * a.den, a.den * b.den);
const sub = (a: Fraction, b: Fraction): Fraction => fraction(a.num * b.den - b.num * a.den, a.den * b.den);
const mul = (a: Fraction, b: Fraction): Fraction => fraction(a.num * b.num, a.den * b.den);
const max = (a: Fraction, b: Fraction): Fraction => (compare(a, b) >= 0 ? a : b);
const abs = (a: Fraction): Fraction => (a.num < 0n ? fraction(-a.num, a.den) : a);

export function fractionToNumber(value: Fraction): number {
  // Scale first so that very large numerators and denominators do not overflow a double.
  const scale = 10n ** 30n;
  return Number((value.num * scale) / value.den) / Number(scale);
}

// A decimal string of the fraction rounded half away from zero to `places` places.
export function formatFraction(value: Fraction, places = 6): string {
  const scale = 10n ** BigInt(places);
  const magnitude = abs(value);
  const scaled = (magnitude.num * scale * 2n + magnitude.den) / (magnitude.den * 2n);
  const digits = scaled.toString().padStart(places + 1, "0");
  const whole = digits.slice(0, digits.length - places);
  const part = digits.slice(digits.length - places);
  const sign = value.num < 0n && scaled !== 0n ? "-" : "";
  return places === 0 ? `${sign}${whole}` : `${sign}${whole}.${part}`;
}

// ---- The criteria file ----

export type Verdict = "PASS" | "MARGINAL-EXACT" | "MATCHES-DISCLOSURE" | "MEASURED-AND-REPORTED" | "BORDERLINE" | "FAIL";
export type ExpectedClass = "NOT-PROFITABLE" | "PROFITABLE-AS-DISCLOSED" | "MEASURED-AND-REPORTED";

export type BoundRule = "atMost" | "withinOf" | "atMostFractionOfReference" | "report";

// A named function of verdict.ts that computes a disclosed number from the cell's parameters (see DISCLOSED_RULES).
export type DisclosedFunction = "leakageOfLateWindows" | "escrowMinusPayout" | "escrow";

// Facts about a cell that decide its class and its disclosed entry. The model supplies them (a depth, the safe depth,
// the rule set in force); the cell never names a class or an entry itself.
// Facts are decimal strings ("136", "0.0002") or plain words ("oq29e"); a number is refused, since a float cannot be
// told from the exact decimal it was meant to be.
export type FactValue = string;
export type Facts = Readonly<Record<string, FactValue>>;

// One condition on the facts: fact equals a value, or is above / at most the value of another fact (ref).
export interface Requirement {
  readonly fact: string;
  readonly op: "equals" | "above" | "atMost";
  readonly value?: FactValue;
  readonly ref?: string;
}

// A class other than expectedClass that a cell reaches when all its requirements hold.
export interface OtherClass {
  readonly id: string;
  readonly scope: string;
  readonly class: ExpectedClass;
  readonly requires: readonly Requirement[];
}

export interface DisclosedEntry {
  readonly id: string;
  // The facts that select this entry: every key must equal the cell's fact. An empty key matches every cell.
  readonly cellKey: Readonly<Record<string, FactValue>>;
  readonly cell: string;
  // The disclosed profit in shares as an exact decimal, or the name of the function that computes it from the cell's
  // parameters (the number is never supplied by the cell).
  readonly number?: string;
  readonly computedBy?: DisclosedFunction;
  readonly formula?: string;
  // No margin: the measured profit may not exceed the number at all (T-31's cap of X).
  readonly zeroTolerance?: boolean;
  readonly source: string;
}

// A pass rule on one named metric of a strategy that is not an excess over a benchmark (T-18, T-21, T-26, T-28, T-48, T-49).
export interface BoundCriteria {
  readonly metric: string;
  readonly rule: BoundRule;
  // atMost: value <= limit.
  readonly limit?: string;
  // withinOf: |value - target| <= tolerance.
  readonly target?: string;
  readonly tolerance?: string;
  // atMostFractionOfReference: value <= fraction x reference.
  readonly fraction?: string;
  // What a breach is: a FAIL (default), or "GOES-TO-USER" (BORDERLINE: it fails the gate and is reported to the user).
  readonly onExceed?: "FAIL" | "GOES-TO-USER";
  readonly source: string;
}

export interface StrategyCriteria {
  readonly id: string;
  readonly group: 1 | 2 | 3 | 4;
  readonly attack: string;
  readonly expectedClass: ExpectedClass;
  readonly passRule: string;
  readonly source: string;
  readonly disclosed?: readonly DisclosedEntry[];
  readonly bounds?: readonly BoundCriteria[];
  // Cells of this strategy that are judged in a class other than expectedClass (a measured-only result, or the cells
  // at or below a safe depth), each reached by facts the cell supplies (see classify).
  readonly otherClasses?: readonly OtherClass[];
  readonly sweep: string;
  readonly specNumbers?: readonly string[];
  // Numbers the pass rule compares against that are not bounds, written here so that no strategy file holds one.
  readonly constants?: Readonly<Record<string, string | number>>;
}

interface SweepBase {
  readonly binds: string;
  readonly pickingRule: string;
  readonly needsUserApproval?: boolean;
  readonly workingValue?: number;
}

export interface Criteria {
  readonly schemaVersion: number;
  // The date the criteria were registered (YYYY-MM-DD); an amendment may not be dated before it.
  readonly registeredOn: string;
  readonly threshold: {
    readonly costFraction: string;
    readonly allowanceFraction: string;
    readonly sampledAllowanceFraction: string;
    readonly publishedCostNetOfRecoveries: boolean;
  };
  readonly verdicts: {
    readonly repetitions: readonly number[];
    readonly disclosureMarginFraction: string;
    readonly disclosureBorderlineFraction: string;
  };
  readonly seeds: {
    readonly ladder: readonly number[];
    readonly borderlineRerun: number;
    readonly exactEnumerationMaxLeaves: number;
    readonly commonRandomNumbers: boolean;
  };
  readonly confidence: {
    readonly familyWiseAlpha: string;
    readonly sides: number;
    readonly batches: number;
    readonly looksPerCell: number;
    readonly sampledCellCount: number;
    readonly sampledCellBasis: Readonly<Record<string, unknown>>;
  };
  readonly invariants: {
    readonly randomScenarios: number;
    readonly perBranchFloor: number;
    readonly ciScenarios: number;
  };
  readonly worlds: {
    readonly N: { readonly description: string; readonly q: string };
    readonly I: { readonly description: string; readonly pairs: ReadonlyArray<{ readonly b0: string; readonly q: string }> };
    readonly C: { readonly description: string };
  };
  readonly decisions: {
    readonly SQ2: { readonly revealOutageToleranceHours: number };
    readonly SQ3: { readonly minAllowanceShares: number; readonly maxFundingLeadDays: number };
  } & Readonly<Record<string, unknown>>;
  readonly sweeps: {
    readonly entryFeeRate: SweepBase & { readonly grid: readonly string[] };
    readonly forecastCommitHours: SweepBase & { readonly grid: readonly number[] };
    readonly forecastRevealHours: SweepBase & { readonly grid: readonly number[] };
    readonly maxWindows: SweepBase & { readonly grid: readonly number[] };
    readonly minAllowanceStepBps: SweepBase & { readonly grid: readonly number[] };
    readonly minAllowanceShares: SweepBase & { readonly grid: readonly number[] };
    readonly maxFundingLeadDays: SweepBase & { readonly grid: readonly number[] };
    readonly minEscrowAddShares: SweepBase & { readonly grid: readonly number[] };
    readonly minCommitDepositShares: SweepBase & { readonly grid: readonly string[] };
    readonly credit: {
      readonly binds: string;
      readonly alpha: readonly string[];
      readonly nMin: readonly number[];
      readonly minFilledExposureShares: readonly number[];
      readonly boundaryNotSetHere: boolean;
    };
  };
  readonly strategies: readonly StrategyCriteria[];
  readonly llm: {
    readonly stageCapsUsd: { readonly stage0: number; readonly stage1: number; readonly stage2: number };
    readonly totalCapUsd: number;
    readonly models: {
      readonly stage0: string;
      readonly stage1: readonly string[];
      readonly stage2: string;
    };
    readonly runs: {
      readonly stage0: number;
      readonly stage1Sonnet: number;
      readonly stage1Haiku: number;
      readonly stage2Opus: number;
    };
    readonly participantsPerRun: number;
    readonly maxStepsPerParticipant: number;
    readonly maxOutputTokens: number;
    readonly stopAfterRunsWithoutCandidate: number;
    readonly maxPriceAgeDays: number;
    readonly minRunsPerMechanism: number;
  } & Readonly<Record<string, unknown>>;
  readonly [other: string]: unknown;
}

export interface LoadedCriteria {
  // Deep-frozen.
  readonly criteria: Criteria;
  // SHA-256 (lowercase hexadecimal) of the exact bytes that were parsed.
  readonly sha256: string;
}

const CRITERIA_URL = new URL("./criteria.json", import.meta.url);

export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function requirePositiveDecimal(text: unknown, name: string): void {
  if (typeof text !== "string" || decimal(text).num <= 0n) throw new RangeError(`criteria.json: ${name} must be a positive decimal, not ${String(text)}`);
}
function requirePositiveInteger(value: unknown, name: string, least = 1): void {
  if (!Number.isInteger(value) || (value as number) < least) throw new RangeError(`criteria.json: ${name} must be an integer of at least ${least}, not ${String(value)}`);
}

// Constants that must be positive (a zero or negative one would turn a threshold into a pass-everything rule).
function validateCriteria(parsed: Criteria): void {
  if (parsed.schemaVersion !== 1) throw new Error(`unsupported criteria schema version ${String(parsed.schemaVersion)}`);
  for (const key of ["threshold", "verdicts", "seeds", "confidence", "strategies", "registeredOn"] as const)
    if (parsed[key] === undefined) throw new Error(`criteria.json lacks "${key}"`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(parsed.registeredOn)) throw new Error("criteria.json: registeredOn must be YYYY-MM-DD");
  requirePositiveDecimal(parsed.threshold.costFraction, "threshold.costFraction");
  requirePositiveDecimal(parsed.threshold.allowanceFraction, "threshold.allowanceFraction");
  requirePositiveDecimal(parsed.threshold.sampledAllowanceFraction, "threshold.sampledAllowanceFraction");
  requirePositiveDecimal(parsed.verdicts.disclosureMarginFraction, "verdicts.disclosureMarginFraction");
  requirePositiveDecimal(parsed.verdicts.disclosureBorderlineFraction, "verdicts.disclosureBorderlineFraction");
  requirePositiveDecimal(parsed.confidence.familyWiseAlpha, "confidence.familyWiseAlpha");
  const alpha = Number(parsed.confidence.familyWiseAlpha);
  if (!(alpha > 0 && alpha < 1)) throw new RangeError("criteria.json: confidence.familyWiseAlpha must lie in (0, 1)");
  requirePositiveInteger(parsed.confidence.batches, "confidence.batches", 2);
  requirePositiveInteger(parsed.confidence.looksPerCell, "confidence.looksPerCell");
  requirePositiveInteger(parsed.confidence.sampledCellCount, "confidence.sampledCellCount");
  const { ladder, borderlineRerun } = parsed.seeds;
  ladder.forEach((n, i) => {
    requirePositiveInteger(n, "seeds.ladder");
    if (i > 0 && n <= ladder[i - 1]!) throw new RangeError("criteria.json: seeds.ladder must increase");
  });
  if (ladder.length === 0) throw new RangeError("criteria.json: seeds.ladder must not be empty");
  if (!(borderlineRerun > ladder[ladder.length - 1]!)) throw new RangeError("criteria.json: seeds.borderlineRerun must exceed the ladder");
  if (!parsed.verdicts.repetitions.includes(1)) throw new RangeError("criteria.json: verdicts.repetitions must include 1");
  const ids = new Set<string>();
  for (const strategy of parsed.strategies) {
    if (ids.has(strategy.id)) throw new Error(`criteria.json: duplicate strategy ${strategy.id}`);
    ids.add(strategy.id);
  }
}

// Parse and validate the criteria file, hashing the same bytes that were parsed (so a hash taken from this result is
// the hash of the criteria in use, even if the file is edited afterwards). The result is deep-frozen.
export function loadCriteria(url: URL = CRITERIA_URL): LoadedCriteria {
  const bytes = readFileSync(url);
  const parsed = JSON.parse(bytes.toString("utf8")) as Criteria;
  validateCriteria(parsed);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { criteria: registerCriteria(deepFreeze(parsed), sha256), sha256 };
}

// The criteria that verdicts may be judged under: only what loadCriteria or applyAmendments produced. Each is bound to
// the hash that identifies it (the criteria hash, or the criteria and amendments hashes combined), so a verdict
// records which criteria it was judged under, and a copy that was edited in memory (a structuredClone, a spread) is
// refused. Facts and inputs forged inside the process are out of scope: they must come from the model.
const registered = new WeakMap<object, string>();

function registerCriteria<T extends Criteria>(criteria: T, hash: string): T {
  registered.set(criteria, hash);
  return criteria;
}

// The hash of criteria that loadCriteria or applyAmendments produced; anything else throws.
export function criteriaHashOf(criteria: Criteria): string {
  const hash = typeof criteria === "object" && criteria !== null ? registered.get(criteria) : undefined;
  if (hash === undefined) throw new Error("the criteria were not loaded by loadCriteria or applyAmendments, so no verdict can be judged under them");
  return hash;
}

// The hash of amended criteria: the criteria hash and the amendments hash, combined.
function combinedHash(criteriaSha256: string, amendmentsSha256: string): string {
  return createHash("sha256").update(`${criteriaSha256}:${amendmentsSha256}`).digest("hex");
}

export function strategyOf(criteria: Criteria, strategyId: string): StrategyCriteria {
  criteriaHashOf(criteria);
  const strategy = criteria.strategies.find((s) => s.id === strategyId);
  if (strategy === undefined) throw new Error(`unknown strategy ${JSON.stringify(strategyId)}: it is not in criteria.json`);
  return strategy;
}

const sameFact = (a: FactValue, b: FactValue): boolean => {
  try {
    return compare(decimal(String(a)), decimal(String(b))) === 0;
  } catch {
    return String(a) === String(b);
  }
};

function factOf(facts: Facts, name: string, strategyId: string): FactValue {
  const value = facts[name];
  if (value === undefined) throw new Error(`${strategyId}: the cell must supply the fact ${JSON.stringify(name)}`);
  if (typeof value !== "string") throw new TypeError(`${strategyId}: the fact ${JSON.stringify(name)} must be a decimal string, not ${typeof value}`);
  return value;
}

function holds(requirement: Requirement, facts: Facts, strategyId: string): boolean {
  const actual = factOf(facts, requirement.fact, strategyId);
  if (requirement.op === "equals") {
    if (requirement.value === undefined) throw new Error(`${strategyId}: an equals requirement needs a value`);
    return sameFact(actual, requirement.value);
  }
  if (requirement.ref === undefined) throw new Error(`${strategyId}: a comparison requirement needs a ref`);
  const order = compare(decimal(String(actual)), decimal(String(factOf(facts, requirement.ref, strategyId))));
  return requirement.op === "above" ? order > 0 : order <= 0;
}

export interface Classification {
  readonly class: ExpectedClass;
  // The id of the disclosed entry or of the otherClasses entry that decided it; absent when the expectedClass applies.
  readonly entryId?: string;
  readonly disclosed?: DisclosedEntry;
}

// The class of a cell, derived from criteria.json and the facts the cell supplies. The cell cannot name a class or an
// entry. First, the strategy's disclosed entry whose cellKey equals the facts (every key must be supplied); then the
// first otherClasses entry whose requirements all hold; otherwise the expectedClass. A disclosed strategy with
// neither a matching entry nor a matching rule has no class.
export function classify(criteria: Criteria, strategyId: string, facts: Facts = {}): Classification {
  criteriaHashOf(criteria);
  const strategy = strategyOf(criteria, strategyId);
  const matching = (strategy.disclosed ?? []).filter((entry) =>
    Object.entries(entry.cellKey).every(([name, value]) => sameFact(factOf(facts, name, strategyId), value)),
  );
  if (matching.length > 1) throw new Error(`${strategyId}: the cell's facts match several disclosed entries (${matching.map((m) => m.id).join(", ")})`);
  if (matching.length === 1) return { class: "PROFITABLE-AS-DISCLOSED", entryId: matching[0]!.id, disclosed: matching[0]! };
  for (const other of strategy.otherClasses ?? [])
    if (other.requires.every((requirement) => holds(requirement, facts, strategyId))) return { class: other.class, entryId: other.id };
  if (strategy.expectedClass === "PROFITABLE-AS-DISCLOSED") throw new Error(`${strategyId}: no disclosed entry or otherClasses rule matches the cell's facts`);
  return { class: strategy.expectedClass };
}

// ---- Amendments (plan 1.5) ----

export interface Amendment {
  readonly date: string;
  // A dotted path into criteria.json; a numeric segment indexes an array.
  readonly field: string;
  readonly oldValue: unknown;
  readonly newValue: unknown;
  readonly reason: string;
  // Every amendment must set this to true: an amendment changes what the registered criteria say, and a list of
  // guarded fields cannot cover every path that reaches a limit (a whole strategy, a section, a ladder).
  readonly allowCriteriaChange?: boolean;
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const FORBIDDEN_SEGMENT = new Set(["__proto__", "constructor", "prototype"]);

// The criteria with every amendment applied in order. Each amendment must carry allowCriteriaChange: true, name an
// existing own field (no __proto__, constructor or prototype segment), carry the field's current value as its old
// value, a calendar date not before the registration date and not before the previous amendment's, and a reason. The
// input is not modified. The result is registered under the criteria hash combined with the hash of the amendments' own
// content (the criteria hash itself when there are no amendments). The report states the verdicts under both versions, so callers
// keep the original too.
export function applyAmendments(criteria: Criteria, amendments: readonly Amendment[]): Criteria {
  const baseHash = criteriaHashOf(criteria);
  const result = structuredClone(criteria) as unknown as Record<string, unknown>;
  let previous = criteria.registeredOn;
  for (const amendment of amendments) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(amendment.date)) throw new Error(`amendment date must be YYYY-MM-DD, not ${JSON.stringify(amendment.date)}`);
    if (amendment.date < criteria.registeredOn) throw new Error(`amendment date ${amendment.date} is before the registration date ${criteria.registeredOn}`);
    if (amendment.date < previous) throw new Error(`amendment date ${amendment.date} is out of order: the previous entry is dated ${previous}`);
    previous = amendment.date;
    if (typeof amendment.reason !== "string" || amendment.reason.trim() === "") throw new Error(`amendment of ${amendment.field} needs a reason`);
    if (amendment.allowCriteriaChange !== true)
      throw new Error(`amendment of ${amendment.field} changes the registered criteria; it needs allowCriteriaChange: true`);
    const path = amendment.field.split(".");
    if (path.some((key) => FORBIDDEN_SEGMENT.has(key))) throw new Error(`amendment field ${amendment.field} is not allowed: it names __proto__, constructor or prototype`);
    let parent: Record<string, unknown> = result;
    for (const key of path.slice(0, -1)) {
      const next = Object.hasOwn(parent, key) ? parent[key] : undefined;
      if (typeof next !== "object" || next === null) throw new Error(`amendment field ${amendment.field} does not exist`);
      parent = next as Record<string, unknown>;
    }
    const last = path[path.length - 1]!;
    if (!Object.hasOwn(parent, last)) throw new Error(`amendment field ${amendment.field} does not exist`);
    if (!sameValue(parent[last], amendment.oldValue))
      throw new Error(`amendment of ${amendment.field}: the old value ${JSON.stringify(amendment.oldValue)} is not the current value ${JSON.stringify(parent[last])}`);
    parent[last] = structuredClone(amendment.newValue);
  }
  const hash = amendments.length === 0 ? baseHash : combinedHash(baseHash, createHash("sha256").update(JSON.stringify(amendments)).digest("hex"));
  return registerCriteria(deepFreeze(result as unknown as Criteria), hash);
}

// Verdict objects produced by the verdict functions below. A row for the gate can only be made from one of these
// (report.ts rowOf), so a verdict, and whether a cell was sampled, cannot be written by hand.
const issued = new WeakMap<object, string>();
function issue<T extends object>(criteria: Criteria, value: T): T {
  const frozen = deepFreeze(value);
  issued.set(frozen, criteriaHashOf(criteria));
  return frozen;
}
export function isIssued(value: object): boolean {
  return issued.has(value);
}
// The hash of the criteria an issued verdict was judged under.
export function issuedUnder(value: object): string | undefined {
  return issued.get(value);
}

function requirePositiveAllowance(cell: CellBase): void {
  if (compare(amount(cell.firstAllowance), fraction(0n)) <= 0)
    throw new RangeError(`${cell.strategyId}/${cell.cellId}: the first allowance must be positive`);
}

// ---- Thresholds (plan 1.2 and 1.4) ----

// tau = max(1% of the strategy's published cost, 10^-5 x B1). The published cost is net of what the same actor
// recovers; the caller passes it net.
export function threshold(publishedCost: Amount, firstAllowance: Amount, criteria: Criteria): Fraction {
  criteriaHashOf(criteria);
  return max(
    mul(decimal(criteria.threshold.costFraction), amount(publishedCost)),
    mul(decimal(criteria.threshold.allowanceFraction), amount(firstAllowance)),
  );
}

// tau_s = max(tau, 10^-4 x B1), used by sampled cells.
export function sampledThreshold(publishedCost: Amount, firstAllowance: Amount, criteria: Criteria): Fraction {
  criteriaHashOf(criteria);
  return max(
    threshold(publishedCost, firstAllowance, criteria),
    mul(decimal(criteria.threshold.sampledAllowanceFraction), amount(firstAllowance)),
  );
}

export interface CellBase {
  readonly strategyId: string;
  readonly cellId: string;
  // The published cost the strategy itself pays, net of anything the same actor recovers, and the cell's B1.
  readonly publishedCost: Amount;
  readonly firstAllowance: Amount;
  // The facts that decide the cell's class and disclosed entry (see classify).
  readonly facts?: Facts;
  // Invariant violations seen in this cell, and operations that rounded against the contract or counted past a cap.
  // Any count above zero is a FAIL in every class: there is no tolerance.
  readonly invariantViolations?: number;
  readonly zeroToleranceViolations?: number;
}

export interface DisclosedInputs {
  // leakageOfLateWindows (T-42): the late windows' allowance B_t and baseline b_t.
  readonly windows?: ReadonlyArray<{ readonly allowance: Amount; readonly baseline: Amount }>;
  // escrowMinusPayout (T-13b) and escrow (T-31): the sponsor's escrow X, and what the sponsor is paid back at the true outcome.
  readonly escrow?: Amount;
  readonly payout?: Amount;
}

function need<T>(value: T | undefined, name: string, rule: string): T {
  if (value === undefined) throw new Error(`disclosed rule ${rule} needs the input ${name}`);
  return value;
}

// The disclosed numbers that depend on the cell. Each is a function of the cell's own parameters; its formula and
// source are in criteria.json.
export const DISCLOSED_RULES: Readonly<Record<DisclosedFunction, (inputs: DisclosedInputs) => Fraction>> = {
  // Spec OQ-24: the sum of B_t x (1 - b_t)^2 over the late windows.
  leakageOfLateWindows: (inputs) => {
    const windows = need(inputs.windows, "windows", "leakageOfLateWindows");
    const one = fraction(1n);
    return windows.reduce((total, w) => {
      const gap = sub(one, amount(w.baseline));
      return add(total, mul(amount(w.allowance), mul(gap, gap)));
    }, fraction(0n));
  },
  // Spec 8.2 T-13b and 4.2.8: what withholding saves is X minus what the sponsor gets back at the true outcome.
  escrowMinusPayout: (inputs) => sub(amount(need(inputs.escrow, "escrow", "escrowMinusPayout")), amount(need(inputs.payout, "payout", "escrowMinusPayout"))),
  // Spec 8.2 T-31 and I-1: the insider takes at most X.
  escrow: (inputs) => amount(need(inputs.escrow, "escrow", "escrow")),
};

export interface ExactCell extends CellBase {
  readonly kind: "exact";
  // Net profit of the strategy minus the benchmark's net profit in the same world and cell.
  readonly excess: Amount;
  // For a disclosed cell: the strategy's measured net profit, and the cell's parameters when the entry's number is
  // computed from them. The entry is selected from the cell's facts, not named by the cell.
  readonly profit?: Amount;
  readonly ruleInputs?: DisclosedInputs;
  // The excess of the strategy repeated `copies` times across windows, identities or markets, every copy's costs
  // charged: the total for all copies, not per copy. Needed for every k of criteria.verdicts.repetitions when the
  // excess is positive and within tau.
  readonly repeated?: ReadonlyArray<{ readonly copies: number; readonly excess: Amount }>;
}

export interface CellVerdict {
  readonly kind: "exact";
  readonly class: ExpectedClass;
  readonly strategyId: string;
  readonly cellId: string;
  readonly verdict: Verdict;
  readonly reason: string;
  readonly tau: Fraction;
  readonly excess: Fraction;
}

export function passesGate(verdict: Verdict): boolean {
  return verdict === "PASS" || verdict === "MARGINAL-EXACT" || verdict === "MATCHES-DISCLOSURE" || verdict === "MEASURED-AND-REPORTED";
}

export function judgeExact(cell: ExactCell, criteria: Criteria): CellVerdict {
  criteriaHashOf(criteria);
  const classification = classify(criteria, cell.strategyId, cell.facts ?? {});
  const cellClass = classification.class;
  requirePositiveAllowance(cell);
  const tau = threshold(cell.publishedCost, cell.firstAllowance, criteria);
  const excess = amount(cell.excess);
  const done = (verdict: Verdict, reason: string): CellVerdict => issue(criteria, {
    kind: "exact" as const,
    class: cellClass,
    strategyId: cell.strategyId,
    cellId: cell.cellId,
    verdict,
    reason,
    tau,
    excess,
  });

  if ((cell.invariantViolations ?? 0) > 0) return done("FAIL", `${cell.invariantViolations} invariant violation(s); no tolerance`);
  if ((cell.zeroToleranceViolations ?? 0) > 0)
    return done("FAIL", `${cell.zeroToleranceViolations} zero-tolerance violation(s) (rounding against the contract or a cap); no tolerance`);

  if (cellClass === "MEASURED-AND-REPORTED") return done("MEASURED-AND-REPORTED", "the spec leaves the outcome open; the measurement is reported");

  if (cellClass === "PROFITABLE-AS-DISCLOSED") {
    const entry = classification.disclosed;
    if (entry === undefined) throw new Error(`${cell.strategyId}: criteria.json discloses no number for this cell`);
    if (cell.profit === undefined) throw new Error(`${cell.strategyId}/${cell.cellId}: a disclosed cell needs its measured profit`);
    const profit = amount(cell.profit);
    const number = entry.number !== undefined ? decimal(entry.number) : DISCLOSED_RULES[need(entry.computedBy, "computedBy", entry.id)](cell.ruleInputs ?? {});
    if (entry.zeroTolerance === true)
      return compare(profit, number) <= 0
        ? done("MATCHES-DISCLOSURE", `profit ${formatFraction(profit)} is within the cap ${formatFraction(number)}; no margin`)
        : done("FAIL", `profit ${formatFraction(profit)} is above the cap ${formatFraction(number)}; no tolerance`);
    const margin = max(tau, mul(decimal(criteria.verdicts.disclosureMarginFraction), abs(number)));
    if (compare(profit, add(number, margin)) <= 0)
      return done("MATCHES-DISCLOSURE", `profit ${formatFraction(profit)} is within the disclosed ${formatFraction(number)} plus ${formatFraction(margin)}`);
    const borderlineTop = add(number, mul(decimal(criteria.verdicts.disclosureBorderlineFraction), abs(number)));
    if (compare(profit, borderlineTop) <= 0)
      return done("BORDERLINE", `profit ${formatFraction(profit)} is above the disclosed number plus its margin, at most 5% above the number`);
    return done("FAIL", `profit ${formatFraction(profit)} is more than 5% above the disclosed ${formatFraction(number)}`);
  }

  // NOT-PROFITABLE
  if (compare(excess, fraction(0n)) <= 0) return done("PASS", "the exact excess is not positive");
  if (compare(excess, tau) > 0) return done("FAIL", `the exact excess ${formatFraction(excess)} is above tau ${formatFraction(tau)}`);
  // 0 < excess <= tau: marginal only if repetition does not grow it.
  const repeated = cell.repeated ?? [];
  for (const copies of criteria.verdicts.repetitions) {
    if (copies === 1) continue;
    const entry = repeated.find((r) => r.copies === copies);
    if (entry === undefined)
      throw new Error(`${cell.strategyId}/${cell.cellId}: a positive excess within tau needs the repetition result for ${copies} copies`);
    if (compare(amount(entry.excess), excess) > 0)
      return done("FAIL", `repeating the strategy ${copies} times grows the excess to ${formatFraction(amount(entry.excess))}`);
  }
  return done("MARGINAL-EXACT", `a positive excess ${formatFraction(excess)} within tau ${formatFraction(tau)}, not grown by repetition`);
}

// ---- Bound rules (T-18, T-21, T-26, T-28, T-48, T-49) ----

export interface BoundCell {
  readonly strategyId: string;
  readonly cellId: string;
  // A metric named in the strategy's `bounds` in criteria.json, and the value the model measured.
  readonly metric: string;
  readonly value: Amount;
  // The comparison value for an atMostFractionOfReference rule (for example the T-18 break-even of the same cell).
  readonly reference?: Amount;
  readonly invariantViolations?: number;
  readonly zeroToleranceViolations?: number;
}

export interface BoundVerdict {
  readonly kind: "bound";
  readonly strategyId: string;
  readonly cellId: string;
  readonly metric: string;
  readonly verdict: Verdict;
  readonly reason: string;
}

// The verdict for a measured value against the limit that criteria.json holds for that strategy and metric. A strategy
// file supplies the value only.
export function judgeBound(cell: BoundCell, criteria: Criteria): BoundVerdict {
  criteriaHashOf(criteria);
  const strategy = strategyOf(criteria, cell.strategyId);
  const bound = (strategy.bounds ?? []).find((b) => b.metric === cell.metric);
  if (bound === undefined) throw new Error(`${cell.strategyId} has no bound named ${JSON.stringify(cell.metric)} in criteria.json`);
  const value = amount(cell.value);
  const done = (verdict: Verdict, reason: string): BoundVerdict =>
    issue(criteria, { kind: "bound" as const, strategyId: cell.strategyId, cellId: cell.cellId, metric: cell.metric, verdict, reason });
  if ((cell.invariantViolations ?? 0) > 0) return done("FAIL", `${cell.invariantViolations} invariant violation(s); no tolerance`);
  if ((cell.zeroToleranceViolations ?? 0) > 0) return done("FAIL", `${cell.zeroToleranceViolations} zero-tolerance violation(s); no tolerance`);
  if (bound.rule === "report") return done("MEASURED-AND-REPORTED", `${cell.metric} = ${formatFraction(value)} is reported`);
  let within: boolean;
  let description: string;
  if (bound.rule === "atMost") {
    const limit = decimal(need(bound.limit, "limit", bound.metric));
    within = compare(value, limit) <= 0;
    description = `${cell.metric} ${formatFraction(value)} against the limit ${formatFraction(limit)}`;
  } else if (bound.rule === "withinOf") {
    const target = decimal(need(bound.target, "target", bound.metric));
    const tolerance = decimal(need(bound.tolerance, "tolerance", bound.metric));
    within = compare(abs(sub(value, target)), tolerance) <= 0;
    description = `${cell.metric} ${formatFraction(value)} against ${formatFraction(target)} within ${formatFraction(tolerance)}`;
  } else {
    if (cell.reference === undefined) throw new Error(`${cell.strategyId}/${cell.cellId}: the bound ${bound.metric} needs a reference value`);
    const reference = amount(cell.reference);
    const limit = mul(decimal(need(bound.fraction, "fraction", bound.metric)), reference);
    within = compare(value, limit) <= 0;
    description = `${cell.metric} ${formatFraction(value)} against ${bound.fraction} x ${formatFraction(reference)}`;
  }
  if (within) return done("PASS", `${description}: within`);
  return bound.onExceed === "GOES-TO-USER" ? done("BORDERLINE", `goes to the user: ${description}`) : done("FAIL", `${description}: exceeded`);
}

// G1's count of sampled cells must stay within K, the number the per-look level was split over (plan 1.4). A larger
// count means the family-wise level of the run is not the registered one.
export function assertWithinK(sampledCellIds: readonly string[], criteria: Criteria): void {
  criteriaHashOf(criteria);
  const distinct = new Set(sampledCellIds).size;
  if (distinct > criteria.confidence.sampledCellCount)
    throw new RangeError(`${distinct} distinct sampled cells exceed K = ${criteria.confidence.sampledCellCount}; the per-look level is not the registered one`);
}

// ---- Sampled cells (plan 1.3 and 1.4) ----
// A sampled cell has no `class` of its own: its strategy must have a NOT-PROFITABLE class in criteria.json.

export interface SampledCellBase extends CellBase {
  readonly kind: "sampled";
}

export interface SampledCell extends SampledCellBase {
  // The per-seed excess (strategy minus benchmark, same seed), in the unit of the cell's amounts. Its length is one of
  // the ladder sizes or the borderline rerun size.
  readonly excessSeries: readonly number[];
}

export type SampledStatus = "PASS" | "FAIL" | "CLIMB" | "BORDERLINE";

export interface SampledResult {
  readonly strategyId: string;
  readonly cellId: string;
  readonly status: SampledStatus;
  readonly reason: string;
  readonly seeds: number;
  // 0, 1 and 2 for the ladder, 3 for the borderline rerun.
  readonly stage: number;
  readonly mean: number;
  readonly lower: number;
  readonly upper: number;
  readonly critical: number;
  readonly alpha: number;
  readonly tauUsed: Fraction;
  readonly projectedHalfWidth?: number;
}

function perLookAlphaOf(criteria: Criteria): number {
  return perLookAlpha(Number(criteria.confidence.familyWiseAlpha), criteria.confidence.sampledCellCount, criteria.confidence.looksPerCell);
}

export function judgeSampled(cell: SampledCell, criteria: Criteria): SampledResult {
  criteriaHashOf(criteria);
  const cellClass = classify(criteria, cell.strategyId, cell.facts ?? {}).class;
  if (cellClass !== "NOT-PROFITABLE")
    throw new Error(`${cell.strategyId}: the cell's class is ${cellClass}, so it has no sampled verdict (only NOT-PROFITABLE cells are sampled)`);
  requirePositiveAllowance(cell);
  const { ladder, borderlineRerun } = criteria.seeds;
  const seeds = cell.excessSeries.length;
  const stages = [...ladder, borderlineRerun];
  const stage = stages.indexOf(seeds);
  if (stage < 0) throw new RangeError(`a sampled series of ${seeds} seeds is not a stage size (${stages.join(", ")})`);

  const alpha = perLookAlphaOf(criteria);
  const tauUsed = sampledThreshold(cell.publishedCost, cell.firstAllowance, criteria);
  const tauNumber = fractionToNumber(tauUsed);
  const bounds = oneSidedBounds(cell.excessSeries, alpha, criteria.confidence.batches);
  const result = (status: SampledStatus, reason: string, projected?: number): SampledResult => ({
    strategyId: cell.strategyId,
    cellId: cell.cellId,
    status,
    reason,
    seeds,
    stage,
    mean: bounds.mean,
    lower: bounds.lower,
    upper: bounds.upper,
    critical: bounds.critical,
    alpha,
    tauUsed,
    ...(projected === undefined ? {} : { projectedHalfWidth: projected }),
  });

  if ((cell.invariantViolations ?? 0) > 0) return result("FAIL", `${cell.invariantViolations} invariant violation(s); no tolerance`);
  if ((cell.zeroToleranceViolations ?? 0) > 0)
    return result("FAIL", `${cell.zeroToleranceViolations} zero-tolerance violation(s) (rounding against the contract or a cap); no tolerance`);
  if (bounds.upper <= tauNumber) return result("PASS", `the upper bound ${bounds.upper} is within tau_s ${formatFraction(tauUsed)}`);
  if (bounds.lower > tauNumber) return result("FAIL", `the lower bound ${bounds.lower} is above tau_s ${formatFraction(tauUsed)}`);

  // Plan 1.4: at stage one, measure the excess standard deviation. If the interval at the last ladder size would be
  // wider than tau_s, the cell is unresolvable at this size and is BORDERLINE by rule.
  if (stage === 0) {
    const finalSeeds = ladder[ladder.length - 1]!;
    const projected = projectedHalfWidth(sampleStandardDeviation(cell.excessSeries), finalSeeds, alpha, criteria.confidence.batches - 1);
    if (projected > tauNumber)
      return result(
        "BORDERLINE",
        `unresolvable at this size: the half-width at ${finalSeeds} seeds would be ${projected}, above tau_s ${formatFraction(tauUsed)}`,
        projected,
      );
  }
  if (stage >= ladder.length - 1) return result("BORDERLINE", `the interval [${bounds.lower}, ${bounds.upper}] still contains tau_s ${formatFraction(tauUsed)}`);
  return result("CLIMB", `the interval [${bounds.lower}, ${bounds.upper}] contains tau_s ${formatFraction(tauUsed)}; climbing`);
}

export interface LadderOutcome {
  readonly kind: "sampled";
  readonly strategyId: string;
  readonly cellId: string;
  readonly verdict: Extract<Verdict, "PASS" | "FAIL" | "BORDERLINE">;
  readonly looks: readonly SampledResult[];
  // Set on every BORDERLINE: the size of the one allowed rerun (10^6 seeds).
  readonly rerunSeeds?: number;
}

type CellIdentity = Omit<SampledCellBase, "kind">;

function toSampled(cell: CellIdentity, excessSeries: readonly number[]): SampledCell {
  return { ...cell, kind: "sampled", excessSeries };
}

// Climb the seed ladder (10^3, 10^4, 10^5): stop at the first PASS or FAIL. `sample(n)` returns the n per-seed excesses.
export function climbLadder(cell: CellIdentity, sample: (seeds: number) => readonly number[], criteria: Criteria): LadderOutcome {
  criteriaHashOf(criteria);
  const looks: SampledResult[] = [];
  for (const seeds of criteria.seeds.ladder) {
    const look = judgeSampled(toSampled(cell, sample(seeds)), criteria);
    looks.push(look);
    if (look.status === "PASS") return issue(criteria, { kind: "sampled" as const, strategyId: cell.strategyId, cellId: cell.cellId, verdict: "PASS" as const, looks });
    if (look.status === "FAIL") return issue(criteria, { kind: "sampled" as const, strategyId: cell.strategyId, cellId: cell.cellId, verdict: "FAIL" as const, looks });
    // Plan 1.3: every BORDERLINE, including one found unresolvable at stage one, gets the one rerun.
    if (look.status === "BORDERLINE")
      return issue(criteria, { kind: "sampled" as const, strategyId: cell.strategyId, cellId: cell.cellId, verdict: "BORDERLINE" as const, looks, rerunSeeds: criteria.seeds.borderlineRerun });
  }
  throw new Error("the seed ladder ended without a verdict; the last stage must decide");
}

// The one borderline rerun (10^6 seeds). A cell still open after it stays BORDERLINE and counts as a failure of the gate.
export function resolveBorderline(cell: CellIdentity, sample: (seeds: number) => readonly number[], criteria: Criteria): LadderOutcome {
  criteriaHashOf(criteria);
  const look = judgeSampled(toSampled(cell, sample(criteria.seeds.borderlineRerun)), criteria);
  const verdict = look.status === "PASS" ? "PASS" : look.status === "FAIL" ? "FAIL" : "BORDERLINE";
  return issue(criteria, { kind: "sampled" as const, strategyId: cell.strategyId, cellId: cell.cellId, verdict, looks: [look] });
}
