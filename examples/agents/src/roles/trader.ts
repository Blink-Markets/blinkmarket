// The trader, the RFQ taker. Each tick it settles any fill still in flight, redeems the markets it
// bought into that are FINAL, and otherwise takes one OPEN market it has not traded yet and has a
// view on: post an RFQ for the side its model favours, verify the quotes makers send back, and, if
// the best one leaves the model an edge of at least MIN_EDGE_BPS, approve exactly what it can cost
// and fill it on chain. A market whose spec cannot be read, or that the model has no view on, is
// never traded: there is no valuation to hold a price against. The wallet, registration and API key
// are the runtime's (`onboard`); the TAKER role is joined here, before the first trade.
//
// The platform only relays RFQs and quotes. It never quotes, signs or fills: this agent verifies a
// quote itself and sends the fill itself. An agent outside this repository imports the same names
// from "@blink/client".
import {
  BaseError,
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
  minTakerFeeOf,
  verifySignedQuote,
} from "@blink/client";
import type { AgentContext } from "../lib/env.ts";
import type { RoleTick } from "../lib/loop.ts";
import { ensureShares, gasWithHeadroom, send } from "../lib/session.ts";
import { traderQuantityOf } from "../lib/sizes.ts";
import type { PendingFill } from "../lib/state.ts";

/** The model's probability of the side it buys must beat the best quote's price by this much. */
const MIN_EDGE_BPS = 500;
const MAX_RFQ_ATTEMPTS = 3;
/**
 * Makers set aside after which a pass gives up: as many as the quotes the relay lists on one RFQ, one
 * per maker. A pass sends at most 22 fill approvals: each one that does not fill either sets its
 * maker aside (the fill is refused, or the quote is refused right after the approval) or ends its RFQ
 * (the quote ran out of time). The twentieth maker ends the pass before all three RFQs can also end
 * that way.
 */
const MAX_REFUSED_MAKERS = 20;
/** Market ids this trader has filled, redeemed, and passed on for lack of an edge (`state.acted`). */
const FILLED = "trader.filled";
const REDEEMED = "trader.redeemed";
const PASSED = "trader.passed";
/** Market ids whose cap, on chain, leaves less room than the quantity (`state.acted`). The room never comes back before FINAL. */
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
  return market.totalMintedPairs + BigInt(quantity) > BigInt(market.maxPairs);
}

/**
 * Remembers a full market and says so once. Pairs are never burned before FINAL, so the room does
 * not come back: the market is not quoted again, not even after a restart.
 */
async function markFull(ctx: AgentContext, marketId: string, quantity: string) {
  actedOn(ctx, FULL).push(marketId);
  await ctx.state.save();
  ctx.log("market_full", { marketId, quantity });
}

const consumedNow = (ctx: AgentContext, digest: Hex) =>
  ctx.publicClient.readContract({
    address: ctx.deployment.generation.markets as Hex,
    abi: agentAbi.markets,
    functionName: "consumed",
    args: [digest],
  });

/** Joins TAKER once; the stake is approved exactly. */
async function ensureTakerRole(ctx: AgentContext) {
  const { generation, params } = ctx.deployment;
  const registry = generation.registry as Hex;
  const held = await ctx.publicClient.readContract({
    address: registry,
    abi: agentAbi.registry,
    functionName: "hasRole",
    args: [ctx.account.address, ROLE.TAKER],
  } as never);
  if (held) return;
  const stake = BigInt(params.minRoleStake);
  await send(ctx, "APPROVE_STAKE", {
    address: collateralOf(ctx.deployment).address as Hex,
    abi: agentAbi.usd,
    functionName: "approve",
    args: [registry, stake],
  });
  await send(ctx, "JOIN_TAKER", {
    address: registry,
    abi: agentAbi.registry,
    functionName: "joinRole",
    args: [ROLE.TAKER, stake],
  });
  ctx.log("joined_role", { role: "trader" });
}

/** Gets the collateral for the most one fill can cost: claims and deposits when the agent holds less (see `ensureShares`). */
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
 * True when the node says the call itself reverts: error code 3, or revert data. viem also calls
 * any `-32603` a reverted call, so its `ContractFunctionRevertedError` alone is no evidence.
 */
function isExecutionRevert(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  const reverts = error.walk((cause) => {
    const { code, data } = cause as { code?: unknown; data?: unknown };
    const bytes = typeof data === "object" && data !== null ? (data as { data?: unknown }).data : data;
    return code === 3 || (typeof bytes === "string" && /^0x[0-9a-fA-F]{8}/.test(bytes));
  });
  return reverts !== null;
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
): Promise<FillResult> {
  const pending: PendingFill = { digest, expiresAt: String(quote["expiresAt"]) };
  ctx.state.data.fills[marketId] = pending;
  await ctx.state.save();
  const request = {
    address: ctx.deployment.generation.markets as Hex,
    abi: agentAbi.markets,
    functionName: "fillQuote",
    args: [quote, signature],
  };
  // The estimate is a step of its own: only a revert it reports says for sure that nothing was sent.
  let sending = false;
  try {
    const estimate = await ctx.publicClient.estimateContractGas({ ...request, account: ctx.account } as never);
    sending = true;
    pending.txHash = await ctx.walletClient.writeContract({ ...request, gas: gasWithHeadroom(estimate) } as never);
  } catch (error) {
    if (!sending && isExecutionRevert(error)) return { landed: false, reason: "FILL_REJECTED_BEFORE_SEND" };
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
  if (fill.landed) actedOn(ctx, FILLED).push(marketId);
  await ctx.state.save();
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
  const [yesShares, noShares] = await ctx.publicClient.readContract({
    address: ctx.deployment.generation.markets as Hex,
    abi: agentAbi.markets,
    functionName: "getPosition",
    args: [BigInt(marketId), ctx.account.address],
  });
  return yesShares === 0n && noShares === 0n;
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

/**
 * RFQ, verify, approve, fill, on the first OPEN market not traded yet, with at most three RFQs. A
 * maker whose fill the chain refuses, or whose quote is refused right after the approval, is not
 * taken again in this pass: its code can accept one check and refuse the next.
 */
async function tradeOne(ctx: AgentContext, s: Settings) {
  const { client, publicClient } = ctx;
  const { params } = ctx.deployment;
  const markets = ctx.deployment.generation.markets as Hex;
  const address = ctx.account.address.toLowerCase();
  const filled = actedOn(ctx, FILLED);
  const now = Number(await chainSeconds(ctx));
  const passed = actedOn(ctx, PASSED);
  const full = actedOn(ctx, FULL);
  const page = await client.listMarkets({ state: "OPEN", limit: 100 });
  // The first open market that is not done with, whose spec can be read and that the model has a
  // view on. Without a view there is no price to hold a quote against, so it is not traded. A
  // market whose cap leaves less room than the quantity is skipped too: the fill would revert
  // `CapExceeded`, and pairs are never burned before FINAL, so the room never comes back. The
  // listing's `mintedPairs` can lag the chain, so a market it shows with room is confirmed on chain.
  let chosen: { marketId: string; probabilityBps: number } | undefined;
  for (const { market: m, spec } of page.items) {
    if (
      m.closeAt <= now ||
      filled.includes(m.marketId) ||
      passed.includes(m.marketId) ||
      full.includes(m.marketId)
    )
      continue;
    if (!spec.ok) continue;
    if (BigInt(m.mintedPairs) + BigInt(s.quantity) > BigInt(m.maxPairs)) continue;
    const probabilityBps = await ctx.model.probabilityBps({
      marketId: BigInt(m.marketId),
      specHash: m.specHash as Hex,
      spec: spec.spec,
    });
    if (probabilityBps === null) continue;
    if (await lacksRoom(ctx, m.marketId, s.quantity)) {
      await markFull(ctx, m.marketId, s.quantity);
      continue;
    }
    chosen = { marketId: m.marketId, probabilityBps };
    break;
  }
  if (!chosen) return;
  await ensureTakerRole(ctx);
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
      // The TAKER role may not be indexed yet: the next tick tries again.
      if (isRefusal(error, "ROLE_REQUIRED")) return;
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
        return { quote, signature, ...verified };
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
    /** Sets the maker aside for the pass; at the cap, the pass ends. */
    const putAside = (maker: string, reason: string) => {
      setAside.add(maker.toLowerCase());
      ctx.log("maker_set_aside", { marketId, maker, reason });
      if (setAside.size >= MAX_REFUSED_MAKERS) throw new Error("NO_USABLE_QUOTE");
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
    // The quotes of this RFQ, cheapest first: a maker set aside moves the pass on to the next one. A
    // new RFQ is posted when none is left, or when a quote runs out of time (after the approval, or
    // as a sent fill).
    while (best) {
      if (worthBps - Number(best.quote.priceBps) < MIN_EDGE_BPS) {
        // With a maker set aside, this is not the best price the market offered: it is not passed on.
        if (setAside.size > 0) {
          ctx.log("no_edge_after_refusal", {
            marketId,
            priceBps: best.quote.priceBps,
            worthBps,
            makersSetAside: setAside.size,
          });
          return;
        }
        // ponytail: a market passed on is not looked at again; re-quote later if prices should be revisited.
        passed.push(marketId);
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
      const checked = await verify(q, best.signature, await chainSeconds(ctx), 1n);
      // Time, not the maker: the approval was slow, or this block is older than the last one.
      if (checked === "EXPIRED" || checked === "NOT_YET_VALID") break;
      const refused =
        typeof checked === "string" ? checked : (await consumedNow(ctx, best.digest)) ? "QUOTE_CONSUMED" : undefined;
      if (refused !== undefined) {
        putAside(q.maker, `${refused}_AFTER_APPROVAL`);
        best = (await verifyAll())[0];
        continue;
      }
      ctx.log("fill_sent", { marketId, side, quantity: s.quantity, priceBps: q.priceBps });
      const fill = await sendFill(
        ctx,
        s,
        marketId,
        {
          marketId: BigInt(q.marketId),
          specHash: q.specHash as Hex,
          maker: q.maker as Hex,
          taker: q.taker as Hex,
          side: Number(q.side),
          quantity: BigInt(q.quantity),
          priceBps: Number(q.priceBps),
          validAfter: BigInt(q.validAfter),
          expiresAt: BigInt(q.expiresAt),
          nonce: BigInt(q.nonce),
          epoch: BigInt(q.epoch),
        },
        best.signature,
        best.digest,
      );
      await closeFill(ctx, marketId, ctx.state.data.fills[marketId]!, fill);
      if (fill.landed) return;
      // An expired, unused quote says nothing about the maker: the send may never have arrived.
      if (fill.reason === "QUOTE_EXPIRED_UNUSED") break;
      // A full market refuses every maker.
      if (await lacksRoom(ctx, marketId, s.quantity)) {
        await markFull(ctx, marketId, s.quantity);
        return;
      }
      putAside(q.maker, fill.reason);
      best = (await verifyAll())[0];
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
  return async (ctx) => {
    s.quantity = options.quantity ?? traderQuantityOf(ctx.deployment.params).toString();
    await settlePending(ctx, s);
    await redeemFinal(ctx);
    await tradeOne(ctx, s);
  };
}

export const trader: RoleTick = createTrader();
