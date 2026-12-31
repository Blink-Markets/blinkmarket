import {
  presets,
  RoleName,
  ClassName,
  OutcomeName,
  type ProtocolAccount,
  type FoldParams,
  type ProtocolMarket,
  type ProtocolProposal,
  type ProtocolDispute,
  type ProtocolRound,
  type ProtocolVote,
  type FeeBreakdown,
  type MakerState,
  type DigestStatus,
  type Anchor,
} from "@blink/schemas";
import {
  add,
  addr,
  ChainProjectionError,
  fail,
  flag,
  hash,
  member,
  num,
  str,
  uint,
  type ProtocolEvent,
} from "./protocol-event-args.ts";
import {
  applyJurorEvent,
  POOL_KEY,
  type JurorLedger,
  type RewardPool,
} from "./protocol-jurors.ts";
import { applyResolutionEvent, feeBreakdown } from "./protocol-resolution.ts";
export { ChainProjectionError };
export type { EventValue, ProtocolEvent } from "./protocol-event-args.ts";
export type { JurorLedger, RewardPool } from "./protocol-jurors.ts";
export { bountyWinnerOf, feeBreakdown } from "./protocol-resolution.ts";
export interface ProtocolPosition {
  marketId: string;
  account: string;
  yesShares: string;
  noShares: string;
  takerBoughtShares: string;
  redeemedPayoutMicros: string;
  /** Collateral paid for the open shares, which INVALID refunds; absent in a p2-alpha-1 deployment. */
  costMicros?: string;
}
export interface ProtocolTemplate {
  templateId: string;
  class: ProtocolMarket["class"];
  parserHash: string;
  uri: string;
}
export interface ProtocolFill {
  marketId: string;
  digest: string;
  maker: string;
  taker: string;
  side: "YES" | "NO";
  quantity: string;
  priceBps: string;
  takerCost: string;
  makerCost: string;
  fee: string;
  blockNumber: string;
  txHash: string;
}
export interface ProtocolProjection {
  accounts: Map<string, ProtocolAccount>;
  templates: Map<string, ProtocolTemplate>;
  markets: Map<string, ProtocolMarket>;
  positions: Map<string, ProtocolPosition>;
  makers: Map<string, MakerState>;
  digests: Map<string, DigestStatus>;
  fills: Map<string, ProtocolFill>;
  anchors: Map<string, Anchor>;
  successors: Map<string, { registry: string; effectiveAt: number }>;
  /** By market id. */
  proposals: Map<string, ProtocolProposal>;
  /** By dispute id. */
  disputes: Map<string, ProtocolDispute>;
  /** Key `disputeId:round`. */
  rounds: Map<string, ProtocolRound>;
  /** Key `disputeId:round:juror`. */
  votes: Map<string, ProtocolVote>;
  jurors: Map<string, JurorLedger>;
  /** The single reward-stream row, key `pool`. */
  rewardPool: Map<string, RewardPool>;
  /** By market id; present once FeesDistributed was folded. */
  fees: Map<string, FeeBreakdown>;
}
const BPS = 10_000n;
export const emptyProtocolProjection = (): ProtocolProjection => ({
  accounts: new Map(),
  templates: new Map(),
  markets: new Map(),
  positions: new Map(),
  makers: new Map(),
  digests: new Map(),
  fills: new Map(),
  anchors: new Map(),
  successors: new Map(),
  proposals: new Map(),
  disputes: new Map(),
  rounds: new Map(),
  votes: new Map(),
  jurors: new Map(),
  rewardPool: new Map(),
  fees: new Map(),
});
/**
 * What the fold needs from the generation Params. A bare number is a credit half-life on top of the
 * baseSepolia preset: only for a fold that reads nothing but credit. The unit is a separate required argument.
 */
export type ProtocolRules = number | FoldParams;
const rulesOf = (rules: ProtocolRules): FoldParams =>
  typeof rules === "number"
    ? { ...presets.baseSepolia, creditHalfLife: rules }
    : rules;
export const tradable = (market: ProtocolMarket, at: number) =>
  market.state === "OPEN" && at < market.closeAt;
/** BlinkRegistry.creditOf: integer right shift, capped at 32 halvings. */
export function creditAt(
  c: { value: number; updatedAt: number } | undefined,
  at: number,
  halfLife: number,
): number {
  if (!c) return 0;
  if (!Number.isSafeInteger(halfLife) || halfLife <= 0 || at < c.updatedAt)
    throw new Error("INVALID_CREDIT_TIME");
  const shift = Math.floor((at - c.updatedAt) / halfLife);
  return shift >= 32 ? 0 : Number(BigInt(c.value) >> BigInt(shift));
}
export function hasRole(
  a: ProtocolAccount | null,
  role: RoleName,
  minStake: string,
): boolean {
  return role === "JUROR"
    ? !!a?.registered
    : !!a?.roles[role]?.active &&
        BigInt(a.roles[role].stakeMicros) >= BigInt(minStake);
}
function account(p: ProtocolProjection, e: ProtocolEvent) {
  const address = addr(e, "account");
  let a = p.accounts.get(address);
  if (!a) {
    a = {
      address,
      registered: false,
      roles: Object.fromEntries(
        RoleName.options.map((r) => [
          r,
          {
            stakeMicros: "0",
            active: false,
            exitRequestedAt: null,
            openObligations: 0,
          },
        ]),
      ) as ProtocolAccount["roles"],
      credit: Object.fromEntries(
        RoleName.options.map((r) => [r, { value: 0, updatedAt: 0 }]),
      ) as ProtocolAccount["credit"],
    };
    p.accounts.set(address, a);
  }
  return a;
}
function market(p: ProtocolProjection, e: ProtocolEvent) {
  return (
    p.markets.get(uint(e, "marketId").toString()) ?? fail(e, "unknown market")
  );
}
function maker(p: ProtocolProjection, e: ProtocolEvent) {
  const address = addr(e, "maker");
  let m = p.makers.get(address);
  if (!m) {
    m = { address, freeMicros: "0", epoch: "0" };
    p.makers.set(address, m);
  }
  return m;
}
function position(p: ProtocolProjection, id: string, address: string) {
  const key = `${id}:${address}`;
  let v = p.positions.get(key);
  if (!v) {
    v = {
      marketId: id,
      account: address,
      yesShares: "0",
      noShares: "0",
      takerBoughtShares: "0",
      redeemedPayoutMicros: "0",
    };
    p.positions.set(key, v);
  }
  return v;
}
// Journal-only events change no projection. Governance is observed, never executed.
export const recordOnlyEvents: Record<
  ProtocolEvent["contract"],
  readonly string[]
> = {
  REGISTRY: ["Imported"],
  JURORS: ["JurorRewarded", "RewardsForfeited"],
  RESOLUTION: ["UnchallengedFinalized"],
  FAUCET: ["Claimed"],
  ANCHOR: [],
  MARKETS: ["EIP712DomainChanged", "KeeperRewarded"],
  GOVERNOR: [
    "EIP712DomainChanged",
    "ProposalCanceled",
    "ProposalCreated",
    "ProposalExecuted",
    "ProposalQueued",
    "ProposalThresholdSet",
    "QuorumNumeratorUpdated",
    "VoteCast",
    "VoteCastWithParams",
    "VotingDelaySet",
    "VotingPeriodSet",
  ],
};
function apply(
  p: ProtocolProjection,
  e: ProtocolEvent,
  rules: FoldParams,
  unit: bigint,
): void {
  const halfLife = rules.creditHalfLife;
  if (recordOnlyEvents[e.contract]?.includes(e.name)) return;
  if (e.contract === "RESOLUTION") return applyResolutionEvent(p, e, rules, unit);
  if (e.contract === "JURORS") return applyJurorEvent(p, e);
  if (e.contract === "REGISTRY") {
    const a = account(p, e);
    if (e.name === "Registered") {
      if (a.registered) fail(e, "duplicate registration");
      a.registered = true;
      return;
    }
    const role = member(e, "role", RoleName.options),
      r = a.roles[role];
    switch (e.name) {
      case "RoleJoined":
        r.stakeMicros = uint(e, "amount").toString();
        r.active = true;
        r.exitRequestedAt = null;
        return;
      case "RoleStakeAdded":
        r.stakeMicros = add(r.stakeMicros, uint(e, "amount"), e);
        return;
      case "RoleSlashed":
        r.stakeMicros = add(r.stakeMicros, -uint(e, "amount"), e);
        return;
      case "RoleExitRequested":
        r.active = false;
        r.exitRequestedAt = Number(e.blockTimestamp);
        return;
      case "RoleWithdrawn":
        r.stakeMicros = add(r.stakeMicros, -uint(e, "amount"), e);
        r.active = false;
        r.exitRequestedAt = null;
        return;
      case "RoleLocked":
      case "RoleUnlocked":
        r.openObligations = num(e, "openObligations");
        return;
      case "CreditGained":
      case "CreditLost":
      case "CreditImported": {
        const c = a.credit[role],
          at = Number(e.blockTimestamp),
          shift = Math.floor((at - c.updatedAt) / halfLife);
        // _materialise preserves partial periods, except when the stored value was zero or expired.
        const updatedAt =
          c.value === 0 || shift >= 32 ? at : c.updatedAt + shift * halfLife;
        a.credit[role] = { value: num(e, "credit"), updatedAt };
        return;
      }
      default:
        fail(e, "unknown registry event");
    }
  }
  if (e.contract === "ANCHOR" && e.name === "Anchored") {
    const root = hash(e, "root");
    p.anchors.set(root, { root, by: addr(e, "by"), anchoredAt: num(e, "at") });
    return;
  }
  if (e.contract === "GOVERNOR" && e.name === "SuccessorAdopted") {
    const registry = addr(e, "registry");
    p.successors.set(registry, {
      registry,
      effectiveAt: num(e, "effectiveAt"),
    });
    return;
  }
  if (e.contract !== "MARKETS") return fail(e, "unknown contract event");
  switch (e.name) {
    case "TemplateRegistered": {
      const templateId = hash(e, "templateId");
      p.templates.set(templateId, {
        templateId,
        class: member(e, "cls", ClassName.options),
        parserHash: hash(e, "parserHash"),
        uri: str(e, "uri"),
      });
      return;
    }
    case "MarketCreated": {
      const marketId = uint(e, "marketId").toString();
      if (marketId === "0" || p.markets.has(marketId))
        fail(e, "duplicate or zero market");
      p.markets.set(marketId, {
        marketId,
        creator: addr(e, "creator"),
        class: member(e, "cls", ClassName.options),
        state: "PENDING",
        templateId: hash(e, "templateId"),
        specHash: hash(e, "specHash"),
        specUri: str(e, "specURI"),
        replay: flag(e, "replay"),
        openAt: num(e, "openAt"),
        closeAt: num(e, "closeAt"),
        proposalDeadline: num(e, "proposalDeadline"),
        hardDeadline: num(e, "hardDeadline"),
        maxPairs: uint(e, "maxPairs").toString(),
        mintedPairs: "0",
        escrowMicros: "0",
        feePoolMicros: "0",
        finalOutcome: null,
        feesDistributed: false,
        creationChallenged: false,
      });
      return;
    }
    case "MakerDeposited": {
      const m = maker(p, e);
      m.freeMicros = add(m.freeMicros, uint(e, "amount"), e);
      return;
    }
    case "MakerWithdrawn": {
      const m = maker(p, e);
      m.freeMicros = add(m.freeMicros, -uint(e, "amount"), e);
      return;
    }
    case "MakerEpochIncremented": {
      const m = maker(p, e),
        epoch = uint(e, "epoch");
      if (epoch !== BigInt(m.epoch) + 1n) fail(e, "epoch sequence");
      m.epoch = epoch.toString();
      return;
    }
    case "MakerFeeCharged": {
      // Emitted just before the fill's QuoteFilled: the maker's fee comes out of its free balance and joins the pool.
      const m = market(p, e),
        mm = maker(p, e),
        fee = uint(e, "fee");
      if (m.state !== "OPEN") fail(e, "maker fee on a market that is not open");
      mm.freeMicros = add(mm.freeMicros, -fee, e);
      m.feePoolMicros = add(m.feePoolMicros, fee, e);
      return;
    }
    case "QuoteCancelled": {
      const digest = hash(e, "digest");
      if (p.digests.get(digest) === "CONSUMED") fail(e, "consumed digest");
      p.digests.set(digest, "CANCELLED");
      return;
    }
    case "MarketOpened": {
      const m = market(p, e);
      if (m.state !== "PENDING") fail(e, "opening non-pending market");
      m.state = "OPEN";
      m.openAt = num(e, "openAt");
      // The schedule arguments are optional: p2-alpha-1's MarketOpened carries only openAt.
      if (e.args.closeAt !== undefined) m.closeAt = num(e, "closeAt");
      if (e.args.proposalDeadline !== undefined) m.proposalDeadline = num(e, "proposalDeadline");
      if (e.args.hardDeadline !== undefined) m.hardDeadline = num(e, "hardDeadline");
      return;
    }
    case "CreationChallenged":
      market(p, e).creationChallenged = true;
      return;
    case "CreationResolved": {
      const m = market(p, e);
      m.creationChallenged = false;
      // A rejected challenge leaves the state to MarketOpened (or MarketCancelled), emitted before this event;
      // the state moves here only while the market is still PENDING.
      if (flag(e, "upheld")) m.state = "CANCELLED";
      else if (m.state === "PENDING") m.state = "OPEN";
      return;
    }
    case "MarketCancelled": {
      const m = market(p, e);
      if (m.state !== "PENDING") fail(e, "cancelling non-pending market");
      m.state = "CANCELLED";
      return;
    }
    case "MarketProposed":
      market(p, e).state = "PROPOSED";
      return;
    case "MarketDisputed":
      market(p, e).state = "DISPUTED";
      return;
    case "MarketFinalized": {
      const m = market(p, e);
      m.state = "FINAL";
      m.finalOutcome = member(e, "outcome", OutcomeName.options);
      return;
    }
    case "QuoteFilled": {
      const m = market(p, e),
        d = hash(e, "digest"),
        mm = maker(p, e),
        taker = addr(e, "taker"),
        q = uint(e, "quantity"),
        price = uint(e, "priceBps"),
        tc = uint(e, "takerCost"),
        mc = uint(e, "makerCost"),
        fee = uint(e, "fee"),
        side = member(e, "side", ["YES", "NO"] as const);
      if (
        m.state !== "OPEN" ||
        p.digests.has(d) ||
        q === 0n ||
        price === 0n ||
        price >= BPS ||
        tc !== q * price * (unit / BPS) ||
        tc + mc !== q * unit ||
        BigInt(m.mintedPairs) + q > BigInt(m.maxPairs)
      )
        fail(e, "inconsistent fill");
      mm.freeMicros = add(mm.freeMicros, -mc, e);
      m.mintedPairs = add(m.mintedPairs, q, e);
      m.escrowMicros = add(m.escrowMicros, q * unit, e);
      m.feePoolMicros = add(m.feePoolMicros, fee, e);
      const bought = position(p, m.marketId, taker),
        sold = position(p, m.marketId, mm.address);
      bought.takerBoughtShares = add(bought.takerBoughtShares, q, e);
      if (side === "YES") {
        bought.yesShares = add(bought.yesShares, q, e);
        sold.noShares = add(sold.noShares, q, e);
      } else {
        bought.noShares = add(bought.noShares, q, e);
        sold.yesShares = add(sold.yesShares, q, e);
      }
      if (rules.resolutionRules !== "p2-alpha-1") {
        bought.costMicros = add(bought.costMicros ?? "0", tc, e);
        sold.costMicros = add(sold.costMicros ?? "0", mc, e);
      }
      p.digests.set(d, "CONSUMED");
      p.fills.set(d, {
        marketId: m.marketId,
        digest: d,
        maker: mm.address,
        taker,
        side,
        quantity: q.toString(),
        priceBps: price.toString(),
        takerCost: tc.toString(),
        makerCost: mc.toString(),
        fee: fee.toString(),
        blockNumber: e.blockNumber.toString(),
        txHash: e.txHash,
      });
      return;
    }
    case "FeesDistributed": {
      const m = market(p, e);
      if (m.feePoolMicros !== uint(e, "amount").toString())
        fail(e, "fee pool mismatch");
      if (m.state !== "FINAL") fail(e, "fees before the final outcome");
      const breakdown = feeBreakdown(
        rules,
        m,
        p.proposals.get(m.marketId),
        [...p.disputes.values()].find(
          (d) => d.marketId === m.marketId && d.kind === "RESULT",
        ),
        BigInt(m.feePoolMicros),
        addr(e, "keeper"),
        BigInt(p.rewardPool.get(POOL_KEY)?.totalStaked ?? "0") === 0n,
      );
      if (breakdown.keeperTip !== uint(e, "keeperTip").toString())
        fail(e, "keeper tip differs from the parameters");
      p.fees.set(m.marketId, breakdown);
      m.feePoolMicros = "0";
      m.feesDistributed = true;
      return;
    }
    case "PositionRedeemed": {
      const m = market(p, e),
        v = p.positions.get(`${m.marketId}:${addr(e, "account")}`),
        yes = uint(e, "yes"),
        no = uint(e, "no"),
        payout = uint(e, "payout");
      if (
        !v ||
        m.state !== "FINAL" ||
        BigInt(v.yesShares) !== yes ||
        BigInt(v.noShares) !== no ||
        yes + no === 0n
      )
        fail(e, "position mismatch");
      const expected =
        m.finalOutcome === "YES"
          ? yes * unit
          : m.finalOutcome === "NO"
            ? no * unit
            : v!.costMicros === undefined
              ? (yes + no) * (unit / 2n)
              : BigInt(v!.costMicros);
      if (payout !== expected) fail(e, "payout mismatch");
      m.escrowMicros = add(m.escrowMicros, -payout, e);
      v!.yesShares = "0";
      v!.noShares = "0";
      if (v!.costMicros !== undefined) v!.costMicros = "0";
      v!.redeemedPayoutMicros = add(v!.redeemedPayoutMicros, payout, e);
      return;
    }
    default:
      fail(e, "unhandled event");
  }
}
/**
 * Pure single-event fold: callers keep their input even when validation fails. `unit` is the base
 * units of one whole collateral token of the deployment (`collateralOf(deployment).unit`); there is no default.
 */
export function applyProtocolEvent(
  p: ProtocolProjection,
  e: ProtocolEvent,
  rules: ProtocolRules,
  unit: bigint,
): ProtocolProjection {
  const next = structuredClone(p);
  apply(next, e, rulesOf(rules), unit);
  return next;
}
/** Folds events into `p` itself, in the order given. When an event is refused, `p` is left half-way: drop it. */
export function foldProtocolEventsInto(
  p: ProtocolProjection,
  events: readonly ProtocolEvent[],
  rules: ProtocolRules,
  unit: bigint,
): void {
  const resolved = rulesOf(rules);
  for (const e of events) apply(p, e, resolved, unit);
}
/**
 * A view of `base` that keeps what each entry was before the fold first reached it. The fold changes an entry only
 * through `set`, or after `get`: what an iteration yields is for reading.
 */
class RecordedMap<V> extends Map<string, V> {
  readonly was = new Map<string, V | undefined>();
  private readonly base: Map<string, V>;
  constructor(base: Map<string, V>) {
    super();
    this.base = base;
  }
  private record(key: string) {
    if (!this.was.has(key)) this.was.set(key, structuredClone(this.base.get(key)));
  }
  override get(key: string) {
    if (this.base.has(key)) this.record(key);
    return this.base.get(key);
  }
  override set(key: string, value: V) {
    this.record(key);
    this.base.set(key, value);
    return this;
  }
  override delete(key: string) {
    this.record(key);
    return this.base.delete(key);
  }
  override clear() {
    for (const key of [...this.base.keys()]) this.delete(key);
  }
  override has(key: string) {
    return this.base.has(key);
  }
  override get size() {
    return this.base.size;
  }
  override keys() {
    return this.base.keys();
  }
  override values() {
    return this.base.values();
  }
  override entries() {
    return this.base.entries();
  }
  override [Symbol.iterator]() {
    return this.base[Symbol.iterator]();
  }
  override forEach(each: (value: V, key: string, map: Map<string, V>) => void) {
    this.base.forEach(each);
  }
}
/**
 * Folds events into `p` itself, in the order given, at a cost that depends on the events and not on the size of `p`.
 * Returns what changed, as `projectionChanges` would, and how to take it back. When an event is refused, `p` is as before.
 */
export function advanceProtocolProjection(
  p: ProtocolProjection,
  events: readonly ProtocolEvent[],
  rules: ProtocolRules,
  unit: bigint,
): { changes: ProjectionChanges; undo: () => void } {
  const kinds = Object.keys(p) as (keyof ProtocolProjection)[];
  const recorded = Object.fromEntries(
    kinds.map((kind) => [kind, new RecordedMap(p[kind] as Map<string, unknown>)]),
  ) as Record<keyof ProtocolProjection, RecordedMap<unknown>>;
  const undo = () => {
    for (const kind of kinds)
      for (const [key, value] of recorded[kind].was)
        if (value === undefined) p[kind].delete(key);
        else (p[kind] as Map<string, unknown>).set(key, value);
  };
  try {
    foldProtocolEventsInto(recorded as unknown as ProtocolProjection, events, rules, unit);
  } catch (error) {
    undo();
    throw error;
  }
  const changes = { removed: [] } as unknown as ProjectionChanges;
  for (const kind of kinds) {
    changes[kind] = [];
    for (const [key, value] of recorded[kind].was)
      if (!p[kind].has(key)) {
        if (value !== undefined) changes.removed.push(`${kind}:${key}`);
      } else if (!sameEntry(value, p[kind].get(key))) changes[kind].push(key);
  }
  return { changes, undo };
}
export const compareEvents = (a: ProtocolEvent, b: ProtocolEvent) =>
  a.blockNumber < b.blockNumber
    ? -1
    : a.blockNumber > b.blockNumber
      ? 1
      : a.logIndex - b.logIndex;
export function foldProtocolEvents(
  events: readonly ProtocolEvent[],
  rules: ProtocolRules,
  unit: bigint,
): ProtocolProjection {
  const p = emptyProtocolProjection();
  foldProtocolEventsInto(p, [...events].sort(compareEvents), rules, unit);
  return p;
}
export type ProjectionChanges = {
  [K in keyof ProtocolProjection]: string[];
} & { removed: string[] };
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, canonical(v)]),
        )
      : value;
const sameEntry = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
export function projectionChanges(
  before: ProtocolProjection,
  after: ProtocolProjection,
): ProjectionChanges {
  const changes = { removed: [] } as unknown as ProjectionChanges;
  for (const kind of Object.keys(after) as (keyof ProtocolProjection)[]) {
    changes[kind] = [];
    for (const [key, value] of after[kind])
      if (!sameEntry(value, before[kind].get(key))) changes[kind].push(key);
    for (const key of before[kind].keys())
      if (!after[kind].has(key)) changes.removed.push(`${kind}:${key}`);
  }
  return changes;
}
