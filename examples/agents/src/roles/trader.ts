// The trader, the RFQ taker. Each tick it settles any fill still in flight, redeems the markets it
// bought into that are FINAL, sells a position when a bid meets its limits (not on p2-alpha-1), and
// otherwise takes one OPEN market it holds nothing in and has a view on: post an RFQ for the side its model favours, verify the quotes makers send back, and, if
// the best one leaves the model an edge of at least its limit (DEFAULT_EDGE_BPS), approve exactly what it can cost
// and fill it on chain. A market whose spec cannot be read, or that the model has no view on, is
// never traded: there is no valuation to hold a price against. A market whose pass ends without a fill
// for a reason that will probably repeat is left alone for a growing number of ticks, and waits behind
// the markets that failed less, so that the others get theirs. The wallet, registration and API key are the runtime's (`onboard`); the role
// that trades is joined here, before the first trade.
//
// The platform only relays RFQs and quotes. It never quotes, signs or fills: this agent verifies a
// quote itself and sends the fill itself. An agent outside this repository imports the same names
// from "@blink/client".
import {
  BaseError,
  decodeEventLog,
  toFunctionSelector,
  type Hex,
} from "viem";
import {
  BlinkApiError,
  DEFAULT_MIN_VALIDITY_SECONDS,
  QuoteVerificationError,
  ROLE,
  agentAbi,
  collateralOf,
  feeOf,
  marketsAbiFor,
  minTakerFeeOf,
  quoteStruct,
  resolutionRulesOf,
  verifySignedQuote,
} from "@blink/client";
import type { AgentContext } from "../lib/env.ts";
import { hasInterest, holdingOf } from "../lib/interest.ts";
import type { RoleTick } from "../lib/loop.ts";
import { listAll } from "../lib/resolution.ts";
import { ensureShares, ensureVaultShares, gasWithHeadroom, roleState, send } from "../lib/session.ts";
import { traderQuantityOf } from "../lib/sizes.ts";
import type { PendingFill } from "../lib/state.ts";

/** The model's probability of the side it buys must beat the best quote's price by this much; it leaves by the same measure. */
const DEFAULT_EDGE_BPS = 500;
/** The gain on its cost that the trader takes once the edge is gone. */
const DEFAULT_GAIN_BPS = 2000;
/** How long the trader waits before it asks again for bids on a position it kept, or for a price in a market without an edge, in chain time. */
const PRICE_CHECK_SECONDS = 60n;
/** The relay holds five open requests an account, for 30 seconds each. The trader keeps two of them for entering markets. */
const RFQ_SECONDS = 30n;
const MAX_OPEN_SALE_REQUESTS = 3;
/** The oldest forecast that the trader still trades on: one missed daily window is allowed for. */
const FORECAST_MAX_AGE_SECONDS = 48 * 3600;
const MAX_RFQ_ATTEMPTS = 3;
/**
 * Makers set aside after which a pass gives up: as many as the quotes the relay lists on one RFQ, one
 * per maker. A pass sends at most 22 fill approvals: each one that does not fill either sets its
 * maker aside (the fill is refused, or the quote is refused right after the approval) or ends its RFQ
 * (the quote ran out of time). The twentieth maker ends the pass before all three RFQs can also end
 * that way.
 */
const MAX_REFUSED_MAKERS = 20;
/**
 * The most gas a fill is sent with, headroom included. A maker's wallet contract runs inside the estimate and can
 * raise it as far as the node allows, and a fill that then reverts costs up to its limit. A fill that needs more is
 * the maker's refusal: it is not sent. The dearest fill, the first of a market, needs about 530,000 with a cheap
 * signature check, so an honest wallet has several hundred thousand gas for its own.
 */
export const MAX_FILL_GAS = 1_500_000n;
/**
 * A market is skipped for 1 tick after its first failed pass (`NO_USABLE_QUOTE`,
 * `no_edge_after_refusal`, `no_edge_after_expiry`, a taker-side refusal, the relay's RFQ limit once a
 * maker has refused), for twice as many after each further one, and for at most this many.
 */
const MAX_BACKOFF_TICKS = 64;
/**
 * The errors of a refused fill estimate whose cause every quote on the market shares, by selector
 * (`agentAbi` does not declare them). The pass stops on one; every other revert sets its maker aside.
 *
 * | `fillQuote` reverts | Cause | The trader |
 * | --- | --- | --- |
 * | CapExceeded (with room left on chain: the taker's share cap) | taker | stops |
 * | CapExceeded (no room left) | market | remembers the market as full |
 * | MarketNotFound, MarketNotOpen, MarketClosed | market | stops |
 * | InvalidQuantity (the quantity is the RFQ's) | taker | stops |
 * | ERC20InsufficientAllowance, ERC20InsufficientBalance (only the taker pays in) | taker | stops |
 * | MissingRole, the taker no longer holding its role | taker | stops |
 * | MissingRole, the taker holding its role | maker | sets the maker aside |
 * | InvalidTaker, InvalidAction, InvalidSpec, InvalidSide, InvalidPrice, InvalidQuoteTime | quote | sets the maker aside |
 * | EpochMismatch, QuoteAlreadyConsumed, QuoteAlreadyCancelled, InvalidSignature | maker | sets the maker aside |
 * | InsufficientMakerBalance | maker | sets the maker aside |
 * | NoPosition, CostTooLow (a sale only: `sellOne` does not read this table) | - | sets the maker aside |
 * | anything else, or no revert data | unknown | sets the maker aside |
 */
const TAKER_SIDE_ERRORS = new Map<string, string>(
  [
    "CapExceeded()",
    "MarketNotFound()",
    "MarketNotOpen()",
    "MarketClosed()",
    "InvalidQuantity()",
    "ERC20InsufficientAllowance(address,uint256,uint256)",
    "ERC20InsufficientBalance(address,uint256,uint256)",
  ].map((signature) => [toFunctionSelector(signature), signature.slice(0, signature.indexOf("("))]),
);
const MISSING_ROLE = toFunctionSelector("MissingRole()");
/** Market ids this trader has filled, redeemed, and (p2-alpha-1 only) passed on for lack of an edge (`state.acted`). */
const FILLED = "trader.filled";
const REDEEMED = "trader.redeemed";
const PASSED = "trader.passed";
/** Market ids this trader sold its shares of and has not entered again. They stay in FILLED: a claim may be left to redeem. */
const EXITED = "trader.exited";
/** Market ids whose cap, on chain, leaves less room than the quantity (`state.acted`). Only a merge makes room again, and p2-alpha-1 has none. */
const FULL = "trader.full";

export type TraderOptions = {
  /** Fixes the side; otherwise the model's probability decides (YES from 50%). */
  side?: "YES" | "NO";
  /** Outcome shares per fill; by default `traderQuantityOf` the deployment's parameters. */
  quantity?: string;
  /** Delay between polls of the API and the chain. */
  pollMs?: number;
  /** How long to wait for quotes, for a receipt and for an uncertain fill to settle (it is never resent). */
  waitMs?: { quotes?: number; receipt?: number; settle?: number; grace?: number };
};
type Settings = {
  side: "YES" | "NO" | undefined;
  quantity: string;
  pollMs: number;
  /** `grace`: how long to keep collecting after the first quote, so that a second maker can undercut it. */
  waits: { quotes: number; receipt: number; settle: number; grace: number };
};
/** `revert`: the revert data of a refused estimate, when the node gave any. */
type FillResult = { landed: true; txHash: string } | { landed: false; reason: string; revert?: string | undefined };
/**
 * The back-off of each market, by id: how many of its passes failed, and the first tick it is looked
 * at again. The count is never lowered. On p2-alpha-1 a fill, a full market and a `no_edge` leave the
 * market for good; on later contracts it can come back, with the count it had. Every other ending, an
 * error included, says nothing for the market. In this process's
 * memory only, never saved: a restart starts fresh.
 */
type Backoffs = { tick: number; markets: Map<string, { failures: number; dueTick: number }> };
/** Why the registry last refused the trader's role, so that it is logged once. In memory only: a restart says it again. */
type RoleMemory = { refused?: string | undefined };

/** `until` ran out of time; the only failure of a poll that means "nothing yet". */
class PollTimeout extends Error {
  constructor(what: string) {
    super(`TIMEOUT waiting for ${what}`);
  }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isRefusal = (error: unknown, ...codes: string[]) =>
  error instanceof BlinkApiError && codes.includes(error.body.code);
const actedOn = (ctx: AgentContext, action: string) => (ctx.state.data.acted[action] ??= []);

async function until<T>(
  s: Settings,
  what: string,
  timeoutMs: number,
  probe: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new PollTimeout(what);
    await sleep(s.pollMs);
  }
}
const canSell = (ctx: AgentContext) => resolutionRulesOf(ctx.deployment) !== "p2-alpha-1";
const edgeOf = (ctx: AgentContext) => ctx.tradeEdgeBps ?? DEFAULT_EDGE_BPS;

/**
 * This agent's probability of YES. Next to the forecaster it is that of its newest forecast, submitted or still waiting to be, so
 * that one run of the model decides both. There is none before the first forecast, and none while the newest one is too old.
 * Alone the trader asks the model.
 */
async function viewOf(ctx: AgentContext, marketId: string, specHash: string, spec: Parameters<AgentContext["model"]["probabilityBps"]>[0]["spec"]) {
  if (canSell(ctx) && ctx.roles?.includes("forecaster")) return forecastOf(ctx, marketId);
  return ctx.model.probabilityBps({ marketId: BigInt(marketId), specHash: specHash as Hex, spec });
}

/** When a saved note was made, or null for one that cannot be read: a damaged record must not stop the trader. */
function checkedAtOf(noteBytes: string): number | null {
  try {
    const at = (JSON.parse(noteBytes) as { checkedAt?: unknown } | null)?.checkedAt;
    return typeof at === "number" ? at : null;
  } catch {
    return null;
  }
}

function forecastOf(ctx: AgentContext, marketId: string): number | null {
  const record = ctx.state.data.watch?.[marketId];
  if (!record) return null;
  const waiting = [record.intent, ...Object.values(record.kept ?? {})].flatMap((intent) => {
    const at = intent ? checkedAtOf(intent.noteBytes) : null;
    return intent && at !== null ? [{ at, probabilityBps: intent.probabilityBps }] : [];
  });
  const submitted = record.prior ? [{ at: record.prior.answeredAt, probabilityBps: record.prior.probabilityBps }] : [];
  const newest = [...submitted, ...waiting].reduce<{ at: number; probabilityBps: number } | null>((a, b) => (a && a.at >= b.at ? a : b), null);
  return newest && Date.now() / 1000 - newest.at <= FORECAST_MAX_AGE_SECONDS ? newest.probabilityBps : null;
}

/** Why the trader sells everything at a bid, or null when it keeps its shares (spec O-57). `received` is after the fee. */
export function exitReason(
  bid: { cost: bigint; received: bigint; priceBps: number; worthBps: number },
  limits: { edgeBps: number; gainBps: number },
): "GAIN" | "OVERPRICED" | null {
  if (bid.priceBps - bid.worthBps >= limits.edgeBps) return "OVERPRICED";
  const gained = (bid.received - bid.cost) * 10_000n >= bid.cost * BigInt(limits.gainBps);
  return gained && bid.worthBps - bid.priceBps < limits.edgeBps ? "GAIN" : null;
}

/** Chain time, never this machine's clock: quotes expire by block timestamp. */
const chainSeconds = async (ctx: AgentContext) =>
  (await ctx.publicClient.getBlock({ blockTag: "latest" })).timestamp;

/**
 * True when the market's cap, read from the chain, leaves less room than the quantity: a fill would
 * revert `CapExceeded`. The API's `mintedPairs` follows the chain with a lag, and two traders can
 * both read room that only one of them gets, so the chain is the source for this decision.
 */
async function lacksRoom(ctx: AgentContext, marketId: string, quantity: string): Promise<boolean> {
  const market = await ctx.publicClient.readContract({
    address: ctx.deployment.generation.markets as Hex,
    abi: agentAbi.markets,
    functionName: "getMarket",
    args: [BigInt(marketId)],
  });
  // Without a merge the escrow is one unit a pair. Merged pairs leave it, and their deferred part stays.
  const { unit } = collateralOf(ctx.deployment);
  return market.escrowMicros + BigInt(quantity) * unit > BigInt(market.maxPairs) * unit;
}

/**
 * Remembers a full market and says so once: the market is not quoted again, not even after a restart.
 * On p2-alpha-1 the room never comes back. On later contracts a merge can make room: `forgetRoom` looks.
 */
async function markFull(ctx: AgentContext, marketId: string, quantity: string) {
  actedOn(ctx, FULL).push(marketId);
  await ctx.state.save();
  ctx.log("market_full", { marketId, quantity });
}

/** Takes a market off the list of full ones once a merge has made room. */
async function forgetRoom(ctx: AgentContext, quantity: string) {
  if (!canSell(ctx)) return;
  const full = actedOn(ctx, FULL);
  for (const marketId of [...full]) {
    if (await lacksRoom(ctx, marketId, quantity)) continue;
    full.splice(full.indexOf(marketId), 1);
    await ctx.state.save();
  }
}

const consumedNow = (ctx: AgentContext, digest: Hex) =>
  ctx.publicClient.readContract({
    address: ctx.deployment.generation.markets as Hex,
    abi: agentAbi.markets,
    functionName: "consumed",
    args: [digest],
  });

const holdsTraderRole = (ctx: AgentContext) =>
  ctx.publicClient.readContract({
    address: ctx.deployment.generation.registry as Hex,
    abi: agentAbi.registry,
    functionName: "hasRole",
    args: [ctx.account.address, ROLE.TRADER],
  } as never);

/** The name of the error when the revert's cause is the taker's or the market's (`TAKER_SIDE_ERRORS`). */
async function takerSideError(ctx: AgentContext, revert: string | undefined): Promise<string | undefined> {
  const selector = revert?.slice(0, 10).toLowerCase() ?? "";
  // `fillQuote` raises it for either party: the chain says which one lacks the role.
  if (selector === MISSING_ROLE) return (await holdsTraderRole(ctx)) ? undefined : "MissingRole";
  return TAKER_SIDE_ERRORS.get(selector);
}

/**
 * Whether this agent holds the role that trades, can join it, or can do neither: a role that is exiting, or was slashed below the
 * minimum, cannot be joined again (`RoleAlreadyJoined`). That is logged once, and the trader waits for its operator:
 * a stake topped up is a role held again, and one withdrawn can be joined.
 */
async function traderRole(ctx: AgentContext, memory: RoleMemory): Promise<"held" | "joinable" | "refused"> {
  const state = await roleState(ctx, ROLE.TRADER);
  if (typeof state === "string") {
    memory.refused = undefined;
    return state;
  }
  if (memory.refused !== state.code)
    ctx.log("role_not_joinable", { role: "trader", code: state.code, stake: state.stake.toString() });
  memory.refused = state.code;
  return "refused";
}

/** Joins the role that trades, just before the first trade; the stake is approved exactly. An agent on a vault that cannot pay it sends nothing. */
async function joinTrader(ctx: AgentContext) {
  const { generation, params } = ctx.deployment;
  const registry = generation.registry as Hex;
  const stake = BigInt(params.minRoleStake);
  await ensureVaultShares(ctx, stake);
  await send(ctx, "APPROVE_STAKE", {
    address: collateralOf(ctx.deployment).address as Hex,
    abi: agentAbi.usd,
    functionName: "approve",
    args: [registry, stake],
  });
  await send(ctx, "JOIN_TRADER", {
    address: registry,
    abi: agentAbi.registry,
    functionName: "joinRole",
    args: [ROLE.TRADER, stake],
  });
  ctx.log("joined_role", { role: "trader" });
}

/** Gets the collateral for the most one fill can cost, when the agent holds less (see `ensureShares`). */
export async function ensureFunds(ctx: AgentContext, quantity: string) {
  const collateral = collateralOf(ctx.deployment);
  // All shares at nearly one whole unit each, plus the fee.
  const shares = BigInt(quantity) * collateral.unit;
  const { params } = ctx.deployment;
  await ensureShares(ctx, shares + feeOf(shares, params.feeBps, minTakerFeeOf(params)));
}

/**
 * Learns whether a fill that was sent landed, and returns only when that is known. A reverted
 * receipt is a definitive miss. Otherwise the transaction may still be pending, so nothing is
 * resent and no replacement RFQ is made until a receipt arrives, `consumed(digest)` shows the
 * fill, or chain time has passed the quote's expiry and the digest is then still unused (a block at
 * or after expiry cannot include the fill).
 */
function awaitFill(ctx: AgentContext, s: Settings, pending: PendingFill): Promise<FillResult> {
  const expiresAt = BigInt(pending.expiresAt);
  return until(s, "the fill's outcome", s.waits.settle, async () => {
    if (pending.txHash !== undefined) {
      const receipt = await ctx.publicClient
        .getTransactionReceipt({ hash: pending.txHash })
        .catch(() => undefined);
      if (receipt)
        return receipt.status === "success"
          ? { landed: true as const, txHash: pending.txHash }
          : { landed: false as const, reason: "FILL_REVERTED" };
    }
    // Chain time first, then the digest: a fill that lands in between is found, and expiry is
    // concluded only when the digest is still unused after the clock has passed it.
    const now = await chainSeconds(ctx);
    if (await consumedNow(ctx, pending.digest))
      return { landed: true as const, txHash: pending.txHash ?? "" };
    return now >= expiresAt
      ? { landed: false as const, reason: "QUOTE_EXPIRED_UNUSED" }
      : undefined;
  });
}

/** The revert data one cause of an error carries, if any. */
function revertBytes(cause: unknown): string | undefined {
  const { data } = cause as { data?: unknown };
  const bytes = typeof data === "object" && data !== null ? (data as { data?: unknown }).data : data;
  return typeof bytes === "string" && /^0x[0-9a-fA-F]{8}/.test(bytes) ? bytes : undefined;
}

/**
 * The refusal the node reports when it says the call itself reverts (error code 3, or revert data),
 * with the data if any; undefined otherwise. viem also calls any `-32603` a reverted call, so its
 * `ContractFunctionRevertedError` alone is no evidence.
 */
function executionRevert(error: unknown): { data: string | undefined } | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const withData = error.walk((cause) => revertBytes(cause) !== undefined);
  if (withData) return { data: revertBytes(withData) };
  return error.walk((cause) => (cause as { code?: unknown }).code === 3) ? { data: undefined } : undefined;
}

/**
 * Whether the node says that no gas up to its own limit is enough for an estimated fill (geth: "gas required exceeds
 * allowance", Base: "out of gas: gas required exceeds"; neither has revert data). The node also lowers that limit to
 * what the taker's balance pays for: only a taker that can pay for the ceiling, at twice the gas price, learns from it
 * that the fill needs more.
 */
async function needsMoreThanCeiling(ctx: AgentContext, error: unknown): Promise<boolean> {
  if (!(error instanceof BaseError)) return false;
  const ranOutOfGas = (cause: unknown) => /gas required exceeds|out of gas/i.test(String((cause as { details?: unknown }).details));
  if (!error.walk(ranOutOfGas)) return false;
  const [balance, gasPrice] = await Promise.all([
    ctx.publicClient.getBalance({ address: ctx.account.address }),
    ctx.publicClient.getGasPrice(),
  ]);
  return balance >= MAX_FILL_GAS * gasPrice * 2n;
}

/**
 * Sends one fill and returns only when its outcome is known. The fill is written to the saved state
 * before it is sent, so a crash or a failed tick cannot make a later tick buy again: that tick
 * settles the same record first.
 */
async function sendFill(
  ctx: AgentContext,
  s: Settings,
  marketId: string,
  quote: Record<string, unknown>,
  signature: Hex,
  digest: Hex,
  sale?: { action: "SELL"; reason: string },
): Promise<FillResult> {
  const pending: PendingFill = { digest, expiresAt: String(quote["expiresAt"]), ...sale };
  ctx.state.data.fills[marketId] = pending;
  await ctx.state.save();
  const request = {
    address: ctx.deployment.generation.markets as Hex,
    abi: marketsAbiFor(ctx.deployment),
    functionName: "fillQuote",
    args: [quote, signature],
  };
  // The estimate is a step of its own: a refusal it reports says for sure that nothing was sent.
  let sending = false;
  try {
    const estimate = await ctx.publicClient.estimateContractGas({ ...request, account: ctx.account } as never);
    const gas = gasWithHeadroom(estimate);
    if (gas > MAX_FILL_GAS) return { landed: false, reason: "FILL_GAS_TOO_HIGH" };
    sending = true;
    pending.txHash = await ctx.walletClient.writeContract({ ...request, gas } as never);
  } catch (error) {
    const revert = sending ? undefined : executionRevert(error);
    if (revert) return { landed: false, reason: "FILL_REJECTED_BEFORE_SEND", revert: revert.data };
    if (!sending && (await needsMoreThanCeiling(ctx, error))) return { landed: false, reason: "FILL_GAS_TOO_HIGH" };
    // Anything else, and any error of the send itself, leaves open whether the fill will land.
    ctx.log("fill_outcome_unknown", { marketId });
    return awaitFill(ctx, s, pending);
  }
  // Outside the try on purpose: a failed save is a failed tick, not an unknown send, and the next
  // tick settles the record from the chain.
  await ctx.state.save();
  try {
    const receipt = await ctx.publicClient.waitForTransactionReceipt({
      hash: pending.txHash,
      timeout: s.waits.receipt,
    });
    return receipt.status === "success"
      ? { landed: true, txHash: pending.txHash }
      : { landed: false, reason: "FILL_REVERTED" };
  } catch {
    ctx.log("fill_outcome_unknown", { marketId });
  }
  return awaitFill(ctx, s, pending);
}

/** Records the end of a fill: the pending record is closed and a landed fill is remembered. */
async function closeFill(ctx: AgentContext, marketId: string, pending: PendingFill, fill: FillResult) {
  delete ctx.state.data.fills[marketId];
  const [filled, exited] = [actedOn(ctx, FILLED), actedOn(ctx, EXITED)];
  if (fill.landed && pending.action === "SELL") exited.push(marketId);
  else if (fill.landed) {
    if (!filled.includes(marketId)) filled.push(marketId);
    if (exited.includes(marketId)) exited.splice(exited.indexOf(marketId), 1);
  }
  await ctx.state.save();
  if (pending.action === "SELL") {
    ctx.log(fill.landed ? "sold" : "sale_missed", { marketId, digest: pending.digest, reason: fill.landed ? pending.reason : fill.reason });
    return;
  }
  if (fill.landed)
    ctx.log("filled", { marketId, digest: pending.digest, txHash: fill.txHash });
  else ctx.log("fill_missed", { marketId, reason: fill.reason });
}

/** A fill left in flight by an earlier tick (or process) is settled before anything else is done. */
async function settlePending(ctx: AgentContext, s: Settings) {
  for (const [marketId, pending] of Object.entries(ctx.state.data.fills))
    await closeFill(ctx, marketId, pending, await awaitFill(ctx, s, pending));
}

/** True when the chain holds no position of this account in the market: nothing is left to redeem. */
async function positionIsEmpty(ctx: AgentContext, marketId: string): Promise<boolean> {
  return !(await hasInterest(ctx, marketId));
}

/**
 * Redeems the markets this trader filled that have become FINAL. A redemption deletes the position,
 * so one that landed but was not recorded (a lost answer, a crash before the save) would revert
 * `NoPosition` if sent again and block every later market. The chain is therefore asked first, and
 * asked again when a send fails: an empty position is a completed redemption, recorded and skipped.
 */
export async function redeemFinal(ctx: AgentContext, filled = actedOn(ctx, FILLED), redeemedKey = REDEEMED) {
  const redeemed = actedOn(ctx, redeemedKey);
  const record = async (marketId: string, fields: Record<string, unknown>) => {
    redeemed.push(marketId);
    await ctx.state.save();
    ctx.log("redeemed", { marketId, ...fields });
  };
  for (const marketId of filled.filter((id) => !redeemed.includes(id))) {
    const { market } = await ctx.client.getMarket({ marketId });
    if (market.state !== "FINAL") continue;
    if (await positionIsEmpty(ctx, marketId)) {
      await record(marketId, { alreadyRedeemed: true });
      continue;
    }
    let receipt: Awaited<ReturnType<typeof send>>;
    try {
      receipt = await send(ctx, "REDEEM", {
        address: ctx.deployment.generation.markets as Hex,
        abi: agentAbi.markets,
        functionName: "redeem",
        args: [BigInt(marketId)],
      });
    } catch (error) {
      // The redemption may have landed although this process never learned it.
      if (!(await positionIsEmpty(ctx, marketId).catch(() => false))) throw error;
      await record(marketId, { alreadyRedeemed: true });
      continue;
    }
    let payoutMicros = "0";
    for (const entry of receipt.logs) {
      try {
        const event = decodeEventLog({ abi: agentAbi.markets, ...entry });
        if (event.eventName === "PositionRedeemed") payoutMicros = event.args.payout.toString();
      } catch {
        // Not an event of the markets ABI.
      }
    }
    await record(marketId, {
      txHash: receipt.transactionHash,
      finalOutcome: market.finalOutcome ?? "INVALID",
      payoutMicros,
    });
  }
}

/** When this process last found no edge in a market, by market id. */
const hadNoEdge = new WeakMap<AgentContext, Map<string, bigint>>();
/** When this process last asked for bids on a position, by market id. */
const askedForBids = new WeakMap<AgentContext, Map<string, bigint>>();
/** When this process first saw no shares in a market it should hold some in, by market id. */
const foundEmpty = new WeakMap<AgentContext, Map<string, bigint>>();

/** How many of the requests to sell that this process posted are still open. */
const openSaleRequests = (ctx: AgentContext, now: bigint) =>
  [...(askedForBids.get(ctx)?.values() ?? [])].filter((at) => now - at < RFQ_SECONDS).length;

/**
 * Asks for bids on one position and sells all of it when the best bid meets `exitReason`. Answers whether it sent a sale. The
 * position is read from the chain, and a sale needs no approval.
 */
async function sellOne(ctx: AgentContext, s: Settings): Promise<boolean> {
  if (!canSell(ctx)) return false;
  const { client, deployment } = ctx;
  const { params } = deployment;
  const asked = askedForBids.get(ctx) ?? new Map<string, bigint>();
  askedForBids.set(ctx, asked);
  const empty = foundEmpty.get(ctx) ?? new Map<string, bigint>();
  foundEmpty.set(ctx, empty);
  const done = [...actedOn(ctx, EXITED), ...actedOn(ctx, REDEEMED)];
  // The position asked about longest ago comes first.
  const last = (id: string) => Number(asked.get(id) ?? 0n);
  for (const marketId of actedOn(ctx, FILLED).filter((id) => !done.includes(id)).sort((a, b) => last(a) - last(b))) {
    const now = await chainSeconds(ctx);
    if (openSaleRequests(ctx, now) >= MAX_OPEN_SALE_REQUESTS) return false;
    if (now - (asked.get(marketId) ?? 0n) < PRICE_CHECK_SECONDS) continue;
    const { market, spec } = await client.getMarket({ marketId });
    if (market.state !== "OPEN" || BigInt(market.closeAt) <= now || !spec.ok) continue;
    const view = await viewOf(ctx, marketId, market.specHash, spec.spec);
    if (view === null) continue;
    const taker = ctx.account.address;
    const yes = await holdingOf(ctx, marketId, taker, "YES");
    const [side, position] = yes.held > 0n ? (["YES", yes] as const) : (["NO", await holdingOf(ctx, marketId, taker, "NO")] as const);
    if (position.held === 0n) {
      // A sale that landed although it was recorded as missed. One empty answer can come from a node that lags.
      const since = empty.get(marketId) ?? now;
      empty.set(marketId, since);
      if (now - since < PRICE_CHECK_SECONDS) continue;
      empty.delete(marketId);
      actedOn(ctx, EXITED).push(marketId);
      await ctx.state.save();
      ctx.log("position_gone", { marketId });
      continue;
    }
    empty.delete(marketId);
    const quantity = position.held.toString();
    const worthBps = side === "YES" ? view : 10_000 - view;
    let rfq: Awaited<ReturnType<typeof client.createRfq>>;
    try {
      rfq = await client.createRfq({ marketId, side, quantity, action: "SELL" });
    } catch (error) {
      // The purchase may not be indexed yet: asked again on the next tick.
      if (error instanceof BlinkApiError && error.body.details?.["reason"] === "NOT_ENOUGH_SHARES") continue;
      // Other requests of this account are open. The rest of the tick goes on.
      if (isRefusal(error, "RFQ_LIMIT_REACHED")) return false;
      throw error;
    }
    // Only a request that was posted starts the wait.
    asked.set(marketId, now);
    ctx.log("rfq_posted", { rfqId: rfq.rfqId, action: "SELL" });
    const best = async () => {
      const blockTime = await chainSeconds(ctx);
      for (const { quote, signature } of (await client.listQuotes(rfq.rfqId)).items) {
        try {
          const sale = await verifySignedQuote(quote, signature as Hex, {
            publicClient: ctx.publicClient,
            deployment,
            unit: collateralOf(deployment).unit,
            market,
            rfq: { marketId, side, quantity, taker, action: "SELL" },
            position: { shares: position.held, cost: position.cost },
            now: blockTime,
            feeBps: params.feeBps,
            minTakerFee: minTakerFeeOf(params),
          });
          return { quote, signature: signature as Hex, sale };
        } catch (error) {
          if (!(error instanceof QuoteVerificationError)) throw error;
          ctx.log("quote_ignored", { maker: quote.maker, code: error.code });
        }
      }
      return undefined;
    };
    const first = await until(s, "a verified bid", s.waits.quotes, best).catch((error: unknown) => {
      if (error instanceof PollTimeout) return undefined;
      throw error;
    });
    if (!first) {
      ctx.log("no_bid", { marketId });
      continue;
    }
    await sleep(s.waits.grace);
    // The highest bid that still has time left; one that ran out while the others were awaited is not sent.
    const bid = await best();
    if (!bid) continue;
    const priceBps = Number(bid.quote.priceBps);
    const limits = { edgeBps: edgeOf(ctx), gainBps: ctx.tradeGainBps ?? DEFAULT_GAIN_BPS };
    const reason = exitReason({ cost: position.cost, received: bid.sale.received, priceBps, worthBps }, limits);
    if (!reason) {
      ctx.log("kept", { marketId, priceBps, worthBps });
      continue;
    }
    ctx.log("sale_sent", { marketId, side, quantity, priceBps, reason });
    const fill = await sendFill(ctx, s, marketId, quoteStruct(bid.quote, deployment), bid.signature, bid.sale.digest, { action: "SELL", reason });
    await closeFill(ctx, marketId, ctx.state.data.fills[marketId]!, fill);
    return true;
  }
  return false;
}

/**
 * RFQ, verify, approve, fill, on one OPEN market it holds nothing in and has not backed off, with at
 * most three RFQs. A maker whose fill the chain refuses, or whose quote is refused right after the
 * approval, is not taken again in this pass: its code can accept one check and refuse the next.
 */
async function tradeOne(ctx: AgentContext, s: Settings, backoffs: Backoffs, memory: RoleMemory) {
  // Without the role, and with no way to join it, no market can be traded: none is looked at.
  const role = await traderRole(ctx, memory);
  if (role === "refused") return;
  const { client, publicClient } = ctx;
  const { params } = ctx.deployment;
  const markets = ctx.deployment.generation.markets as Hex;
  const address = ctx.account.address.toLowerCase();
  await forgetRoom(ctx, s.quantity);
  const exited = actedOn(ctx, EXITED);
  const held = actedOn(ctx, FILLED).filter((id) => !exited.includes(id));
  const now = Number(await chainSeconds(ctx));
  const passed = actedOn(ctx, PASSED);
  const recent = hadNoEdge.get(ctx) ?? new Map<string, bigint>();
  hadNoEdge.set(ctx, recent);
  const full = actedOn(ctx, FULL);
  const listed = await listAll(ctx, "OPEN");
  // The first open market that is not done with, whose spec can be read and that the model has a
  // view on, taking the ones with the fewest failed passes first, and among equals the one that had
  // no edge longest ago (then listing order): a market that never failed is not kept waiting by ones that did,
  // nor by ones that had no edge. Without a view there is no price to hold a quote against, so it is not traded. A
  // market whose cap leaves less room than the quantity is skipped too: the fill would revert
  // `CapExceeded`. The
  // listing's `mintedPairs` can lag the chain, so a market it shows with room is confirmed on chain.
  let chosen: { marketId: string; probabilityBps: number } | undefined;
  const failuresOf = (marketId: string) => backoffs.markets.get(marketId)?.failures ?? 0;
  const noEdgeAt = (marketId: string) => Number(recent.get(marketId) ?? 0n);
  const items = listed.sort(
    ({ market: a }, { market: b }) => failuresOf(a.marketId) - failuresOf(b.marketId) || noEdgeAt(a.marketId) - noEdgeAt(b.marketId),
  );
  for (const { market: m, spec } of items) {
    if (
      m.closeAt <= now ||
      held.includes(m.marketId) ||
      passed.includes(m.marketId) ||
      full.includes(m.marketId) ||
      (backoffs.markets.get(m.marketId)?.dueTick ?? 0) > backoffs.tick ||
      BigInt(now) - (recent.get(m.marketId) ?? 0n) < PRICE_CHECK_SECONDS
    )
      continue;
    if (!spec.ok) continue;
    if (BigInt(m.mintedPairs) + BigInt(s.quantity) > BigInt(m.maxPairs)) continue;
    const probabilityBps = await viewOf(ctx, m.marketId, m.specHash, spec.spec);
    if (probabilityBps === null) continue;
    if (await lacksRoom(ctx, m.marketId, s.quantity)) {
      await markFull(ctx, m.marketId, s.quantity);
      continue;
    }
    chosen = { marketId: m.marketId, probabilityBps };
    break;
  }
  if (!chosen) return;
  const failures = failuresOf(chosen.marketId);
  if (role === "joinable") await joinTrader(ctx);
  await ensureFunds(ctx, s.quantity);
  const { market } = await client.getMarket({ marketId: chosen.marketId });
  const marketId = market.marketId;
  const view = chosen.probabilityBps;
  const side = s.side ?? (view >= 5000 ? "YES" : "NO");
  // What the model thinks the shares it buys are worth.
  const worthBps = side === "YES" ? view : 10_000 - view;
  ctx.log("trading", { marketId, side });
  // In lower case. Not saved: the next pass asks these makers again, as a wallet can be fixed.
  const setAside = new Set<string>();
  /** The longest a quote of this pass was held, in chain seconds, when it ran out of time before it was filled. */
  let slowSeconds: bigint | undefined;
  const ranOut = (heldSeconds: bigint) => {
    if (slowSeconds === undefined || heldSeconds > slowSeconds) slowSeconds = heldSeconds;
  };
  /** Leaves the market alone for a while; never for good. */
  const leaveAlone = (reason: string, count: number, skipTicks: number) => {
    backoffs.markets.set(marketId, { failures: count, dueTick: backoffs.tick + skipTicks + 1 });
    ctx.log("market_backoff", { marketId, reason, failures: count, skipTicks });
  };
  /** The pass failed: each further one leaves the market alone twice as long. */
  const backOff = (reason: string) =>
    leaveAlone(reason, failures + 1, Math.min(2 ** failures, MAX_BACKOFF_TICKS));
  const giveUp = () => {
    backOff("NO_USABLE_QUOTE");
    throw new Error("NO_USABLE_QUOTE");
  };

  for (let attempt = 1; ; attempt++) {
    if (attempt > MAX_RFQ_ATTEMPTS) giveUp();
    // A fill the node refused, or a quote that went stale, can mean another trader took the room.
    if (attempt > 1 && (await lacksRoom(ctx, marketId, s.quantity))) {
      await markFull(ctx, marketId, s.quantity);
      return;
    }
    let rfq: Awaited<ReturnType<typeof client.createRfq>>;
    try {
      rfq = await client.createRfq({ marketId, side, quantity: s.quantity });
    } catch (error) {
      // The role may not be indexed yet: the next tick tries again.
      if (isRefusal(error, "ROLE_REQUIRED")) return;
      // The limit on open RFQs is the taker's, not this market's. A pass in which a maker refused has
      // still failed; otherwise the next tick goes to another market and nothing is counted.
      if (isRefusal(error, "RFQ_LIMIT_REACHED")) {
        if (setAside.size > 0) backOff("RFQ_LIMIT_REACHED");
        else leaveAlone("RFQ_LIMIT_REACHED", failures, 1);
        // Its own requests to sell share the limit with this one: that is no error.
        if (openSaleRequests(ctx, await chainSeconds(ctx)) > 0) return;
      }
      throw error;
    }
    ctx.log("rfq_posted", { rfqId: rfq.rfqId });
    type Quote = Parameters<typeof verifySignedQuote>[0];
    /** Checks one quote against chain time `now`; a refused one is logged and its code returned. */
    const verify = async (quote: Quote, signature: Hex, now: bigint, minValiditySeconds?: bigint) => {
      try {
        const verified = await verifySignedQuote(quote, signature, {
          publicClient,
          deployment: ctx.deployment,
          unit: collateralOf(ctx.deployment).unit,
          market,
          rfq: { marketId, side, quantity: s.quantity, taker: address },
          now,
          feeBps: params.feeBps,
          minTakerFee: minTakerFeeOf(params),
          minValiditySeconds,
        });
        return { quote, signature, checkedAt: now, ...verified };
      } catch (error) {
        if (!(error instanceof QuoteVerificationError)) throw error;
        ctx.log("quote_ignored", { maker: quote.maker, code: error.code });
        return error.code;
      }
    };
    const verifyAll = async () => {
      const blockTime = await chainSeconds(ctx);
      const verified = [];
      for (const { quote, signature } of (await client.listQuotes(rfq.rfqId)).items) {
        if (setAside.has(quote.maker.toLowerCase())) continue;
        const checked = await verify(quote, signature as Hex, blockTime);
        if (typeof checked !== "string") verified.push(checked);
      }
      return verified;
    };
    /**
     * The quote to take: the cheapest, until one ran out of time under its approval or its fill. From then on it
     * is the cheapest that outlasts another wait as long, with the usual time to fill on top; when none does, the one
     * that lasts longest. So makers of short quotes cannot keep a usable one from being taken, and nobody is set
     * aside for a slow approval.
     */
    const pick = (quotes: Awaited<ReturnType<typeof verifyAll>>) => {
      const slow = slowSeconds;
      if (slow === undefined) return quotes[0];
      const lasts = (q: (typeof quotes)[number]) => BigInt(q.quote.expiresAt) - q.checkedAt;
      return (
        quotes.find((q) => lasts(q) >= slow + DEFAULT_MIN_VALIDITY_SECONDS) ??
        quotes.reduce<(typeof quotes)[number] | undefined>((a, b) => (a && lasts(a) >= lasts(b) ? a : b), undefined)
      );
    };
    /** Sets the maker aside for the pass; at the cap, the pass ends. */
    const putAside = (maker: string, reason: string) => {
      setAside.add(maker.toLowerCase());
      ctx.log("maker_set_aside", { marketId, maker, reason });
      if (setAside.size >= MAX_REFUSED_MAKERS) giveUp();
    };
    // Quotes arrive while the RFQ is open (30 seconds); the API lists them cheapest first.
    // Only running out of time means "no quote": a refusal of the API (429, INDEX_STALE) or a node
    // error goes to the loop, which backs off instead of posting more RFQs.
    let best = await until(s, "a verified quote", s.waits.quotes, async () => pick(await verifyAll())).catch(
      (error: unknown) => {
        if (error instanceof PollTimeout) return undefined;
        throw error;
      },
    );
    if (!best) continue;
    // Give the other makers a moment to undercut the first quote, then choose again among those still good.
    await sleep(s.waits.grace);
    best = pick(await verifyAll()) ?? best;
    // The quotes of this RFQ, cheapest first: a maker set aside moves the pass on to the next one. A
    // new RFQ is posted when none is left, or when a quote runs out of time (after the approval, or
    // as a sent fill).
    while (best) {
      if (worthBps - Number(best.quote.priceBps) < edgeOf(ctx)) {
        // With a maker set aside, or a quote lost to time, this is not the best price the market offered: it is
        // not passed on.
        if (setAside.size > 0 || slowSeconds !== undefined) {
          const reason = setAside.size > 0 ? "no_edge_after_refusal" : "no_edge_after_expiry";
          ctx.log(reason, {
            marketId,
            priceBps: best.quote.priceBps,
            worthBps,
            makersSetAside: setAside.size,
          });
          backOff(reason);
          return;
        }
        // A price can come back: later contracts let the trader enter again, so there it looks again after a while.
        if (canSell(ctx)) recent.set(marketId, await chainSeconds(ctx));
        else passed.push(marketId);
        await ctx.state.save();
        ctx.log("no_edge", { marketId, priceBps: best.quote.priceBps, worthBps });
        return;
      }
      // The approval covers the cost and the fee, never more.
      await send(ctx, "APPROVE_FILL", {
        address: collateralOf(ctx.deployment).address as Hex,
        abi: agentAbi.usd,
        functionName: "approve",
        args: [markets, best.maxCost],
      });
      // The quote must still be usable and unused now that the approval has landed. The approval of a
      // quote that is not sent stays until the next one overwrites it.
      const q = best.quote;
      const now = await chainSeconds(ctx);
      const checked = await verify(q, best.signature, now, 1n);
      // Time, not the maker: the approval was slow, or this block is older than the last one.
      if (checked === "EXPIRED") {
        ranOut(now - best.checkedAt);
        break;
      }
      if (checked === "NOT_YET_VALID") break;
      const refused =
        typeof checked === "string" ? checked : (await consumedNow(ctx, best.digest)) ? "QUOTE_CONSUMED" : undefined;
      if (refused !== undefined) {
        putAside(q.maker, `${refused}_AFTER_APPROVAL`);
        best = pick(await verifyAll());
        continue;
      }
      ctx.log("fill_sent", { marketId, side, quantity: s.quantity, priceBps: q.priceBps });
      const fill = await sendFill(
        ctx,
        s,
        marketId,
        quoteStruct(q, ctx.deployment),
        best.signature,
        best.digest,
      );
      await closeFill(ctx, marketId, ctx.state.data.fills[marketId]!, fill);
      if (fill.landed) return;
      // An expired, unused quote says nothing about the maker: the send may never have arrived.
      if (fill.reason === "QUOTE_EXPIRED_UNUSED") {
        ranOut((await chainSeconds(ctx)) - best.checkedAt);
        break;
      }
      // A full market refuses every maker.
      if (await lacksRoom(ctx, marketId, s.quantity)) {
        await markFull(ctx, marketId, s.quantity);
        return;
      }
      // Nor does the taker's or the market's own state spare any maker. Only a refused estimate
      // says which it is: the cause of a mined revert is not read, and sets the maker aside.
      const blocked = await takerSideError(ctx, fill.revert);
      if (blocked !== undefined) {
        ctx.log("fill_blocked", { marketId, error: blocked });
        backOff(blocked);
        return;
      }
      putAside(q.maker, fill.reason);
      best = pick(await verifyAll());
    }
  }
}

/** A trader with its own waits and sides, for tests; `trader` below is the default one. */
export function createTrader(options: TraderOptions = {}): RoleTick {
  const s: Settings = {
    side: options.side,
    quantity: "",
    pollMs: options.pollMs ?? 1000,
    waits: {
      quotes: options.waitMs?.quotes ?? 20_000,
      receipt: options.waitMs?.receipt ?? 180_000,
      settle: options.waitMs?.settle ?? 180_000,
      grace: options.waitMs?.grace ?? 2 * (options.pollMs ?? 1000),
    },
  };
  const backoffs: Backoffs = { tick: 0, markets: new Map() };
  const memory: RoleMemory = {};
  return async (ctx) => {
    backoffs.tick++;
    s.quantity = options.quantity ?? traderQuantityOf(ctx.deployment.params).toString();
    await settlePending(ctx, s);
    await redeemFinal(ctx);
    if (!(await sellOne(ctx, s))) await tradeOne(ctx, s, backoffs, memory);
  };
}

export const trader: RoleTick = createTrader();
