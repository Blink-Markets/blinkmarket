// The trader, the RFQ taker. Each tick it settles any fill still in flight, redeems the markets it
// bought into that are FINAL, sells a position when a bid meets its limits (not on p2-alpha-1), and
// otherwise takes one OPEN market it holds nothing in and has a view on: post an RFQ for the side its model favours, verify the quotes makers send back, and, if
// the best one leaves the model an edge of at least MIN_EDGE_BPS, approve exactly what it can cost
// and fill it on chain. A market whose spec cannot be read, or that the model has no view on, is
// never traded: there is no valuation to hold a price against. The wallet, registration and API key
// are the runtime's (`onboard`); the role that trades is joined here, before the first trade.
//
// The platform only relays RFQs and quotes. It never quotes, signs or fills: this agent verifies a
// quote itself and sends the fill itself. An agent outside this repository imports the same names
// from "@blink/client".
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeEventLog,
  type Hex,
} from "viem";
import {
  BlinkApiError,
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
import { ensureShares, send } from "../lib/session.ts";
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
type FillResult = { landed: true; txHash: string } | { landed: false; reason: string };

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

/** Joins the role that trades once; the stake is approved exactly. */
async function ensureTraderRole(ctx: AgentContext) {
  const { generation, params } = ctx.deployment;
  const registry = generation.registry as Hex;
  const held = await ctx.publicClient.readContract({
    address: registry,
    abi: agentAbi.registry,
    functionName: "hasRole",
    args: [ctx.account.address, ROLE.TRADER],
  } as never);
  if (held) return;
  const stake = BigInt(params.minRoleStake);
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
  try {
    pending.txHash = await ctx.walletClient.writeContract({
      address: ctx.deployment.generation.markets as Hex,
      abi: marketsAbiFor(ctx.deployment),
      functionName: "fillQuote",
      args: [quote, signature],
    } as never);
  } catch (error) {
    // The node refused it before broadcasting (the call would revert): nothing is pending.
    if (
      error instanceof BaseError &&
      error.walk((e) => e instanceof ContractFunctionRevertedError)
    )
      return { landed: false, reason: "FILL_REJECTED_BEFORE_SEND" };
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

/** When this process last asked for a price to enter a market, by market id. */
const askedForPrice = new WeakMap<AgentContext, Map<string, bigint>>();
/** When this process last asked for bids on a position, by market id. */
const askedForBids = new WeakMap<AgentContext, Map<string, bigint>>();
/** When this process first saw no shares in a market it should hold some in, by market id. */
const foundEmpty = new WeakMap<AgentContext, Map<string, bigint>>();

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
    if ([...asked.values()].filter((at) => now - at < RFQ_SECONDS).length >= MAX_OPEN_SALE_REQUESTS) return false;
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

/** RFQ, verify, approve, fill, on the first OPEN market it holds nothing in. A quote that expires or is taken first is replaced. */
async function tradeOne(ctx: AgentContext, s: Settings) {
  const { client, publicClient } = ctx;
  const { params } = ctx.deployment;
  const markets = ctx.deployment.generation.markets as Hex;
  const address = ctx.account.address.toLowerCase();
  await forgetRoom(ctx, s.quantity);
  const exited = actedOn(ctx, EXITED);
  const held = actedOn(ctx, FILLED).filter((id) => !exited.includes(id));
  const now = Number(await chainSeconds(ctx));
  const passed = actedOn(ctx, PASSED);
  const recent = askedForPrice.get(ctx) ?? new Map<string, bigint>();
  askedForPrice.set(ctx, recent);
  const full = actedOn(ctx, FULL);
  const page = await client.listMarkets({ state: "OPEN", limit: 100 });
  // The first open market that is not done with, whose spec can be read and that the model has a
  // view on. Without a view there is no price to hold a quote against, so it is not traded. A
  // market whose cap leaves less room than the quantity is skipped too: the fill would revert
  // `CapExceeded`. The
  // listing's `mintedPairs` can lag the chain, so a market it shows with room is confirmed on chain.
  let chosen: { marketId: string; probabilityBps: number } | undefined;
  // The one asked for longest ago comes first, so markets without an edge do not keep the others waiting.
  const last = (item: (typeof page.items)[number]) => Number(recent.get(item.market.marketId) ?? 0n);
  for (const { market: m, spec } of [...page.items].sort((a, b) => last(a) - last(b))) {
    if (
      m.closeAt <= now ||
      held.includes(m.marketId) ||
      passed.includes(m.marketId) ||
      full.includes(m.marketId) ||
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
  await ensureTraderRole(ctx);
  await ensureFunds(ctx, s.quantity);
  const { market } = await client.getMarket({ marketId: chosen.marketId });
  const marketId = market.marketId;
  const view = chosen.probabilityBps;
  const side = s.side ?? (view >= 5000 ? "YES" : "NO");
  // What the model thinks the shares it buys are worth.
  const worthBps = side === "YES" ? view : 10_000 - view;
  ctx.log("trading", { marketId, side });

  for (let attempt = 1; ; attempt++) {
    if (attempt > MAX_RFQ_ATTEMPTS) throw new Error("NO_USABLE_QUOTE");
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
      // Its requests to sell share the limit with this one: a later tick has room again.
      if (canSell(ctx) && isRefusal(error, "RFQ_LIMIT_REACHED")) return;
      throw error;
    }
    // A price can come back: later contracts let the trader enter again, so there it looks again after a while.
    if (canSell(ctx)) recent.set(marketId, await chainSeconds(ctx));
    ctx.log("rfq_posted", { rfqId: rfq.rfqId });
    const verifyAll = async (minValiditySeconds?: bigint) => {
      const blockTime = await chainSeconds(ctx);
      const verified = [];
      for (const { quote, signature } of (await client.listQuotes(rfq.rfqId)).items) {
        try {
          verified.push({
            quote,
            signature: signature as Hex,
            ...(await verifySignedQuote(quote, signature as Hex, {
              publicClient,
              deployment: ctx.deployment,
              unit: collateralOf(ctx.deployment).unit,
              market,
              rfq: { marketId, side, quantity: s.quantity, taker: address },
              now: blockTime,
              feeBps: params.feeBps,
              minTakerFee: minTakerFeeOf(params),
              minValiditySeconds,
            })),
          });
        } catch (error) {
          if (!(error instanceof QuoteVerificationError)) throw error;
          ctx.log("quote_ignored", { maker: quote.maker, code: error.code });
        }
      }
      return verified;
    };
    // Quotes arrive while the RFQ is open (30 seconds); the API lists them cheapest first.
    // Only running out of time means "no quote": a refusal of the API (429, INDEX_STALE) or a node
    // error goes to the loop, which backs off instead of posting more RFQs.
    let best = await until(s, "a verified quote", s.waits.quotes, async () => (await verifyAll())[0]).catch(
      (error: unknown) => {
        if (error instanceof PollTimeout) return undefined;
        throw error;
      },
    );
    if (!best) continue;
    // Give the other makers a moment to undercut the first quote, then take the cheapest still good.
    await sleep(s.waits.grace);
    best = (await verifyAll())[0] ?? best;
    if (worthBps - Number(best.quote.priceBps) < edgeOf(ctx)) {
      if (!canSell(ctx)) passed.push(marketId);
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
    // The quote must still be usable and unused now that the approval has landed.
    const stillGood = (await verifyAll(1n)).find((v) => v.digest === best.digest);
    if (!stillGood || (await consumedNow(ctx, best.digest))) continue;
    const q = best.quote;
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
  return async (ctx) => {
    s.quantity = options.quantity ?? traderQuantityOf(ctx.deployment.params).toString();
    await settlePending(ctx, s);
    await redeemFinal(ctx);
    if (!(await sellOne(ctx, s))) await tradeOne(ctx, s);
  };
}

export const trader: RoleTick = createTrader();
