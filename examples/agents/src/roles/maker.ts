// The maker. It deposits a working balance once (by a saved nonce, so a deposit cannot land twice), then answers every open RFQ in a market where its
// model has a view with a signed quote: the model's probability for the RFQ's side, plus a fixed
// half-spread, living 30 seconds. A holder that asks to sell gets a bid (`bidFor`), for shares that pair with the maker's own. The platform only relays the quote; the taker verifies and fills it.
// On shutdown `makerStop` raises the maker epoch, which voids every quote still out.
import { randomBytes } from "node:crypto";
import { type Hex } from "viem";
import { BlinkApiError, agentAbi, collateralOf, quoteTypedData, saleTermsOf } from "@blink/client";
import type { AgentContext, AgentDeployment } from "../lib/env.ts";
import { confirmedHead, scanEvents, withScanBudget } from "../lib/events.ts";
import { holdingOf } from "../lib/interest.ts";
import type { RoleTick } from "../lib/loop.ts";
import { ensureRoleShares, refuseLeftOut, send } from "../lib/session.ts";
import { makerBalanceUnitsOf } from "../lib/sizes.ts";
import { redeemFinal } from "./trader.ts";

const HALF_SPREAD_BPS = 300;
const QUOTE_LIFETIME_SECONDS = 30n;
/** A quote with less than this left before the market closes is not worth posting. */
const MIN_LIFETIME_SECONDS = 10n;
const DEPOSITED = "maker.deposited";
/** The RFQs this process has dealt with: the relay holds one quote per maker per RFQ. */
const answered = new WeakMap<AgentContext, Set<string>>();
/**
 * The quotes of this process that can still be filled, each with the side of the maker's own shares that it uses up. A bid for
 * YES counts on the maker's NO. So does an opening quote that sells NO: the maker gets YES, and they merge. A restart forgets
 * the list, and `makerStop` voids the quotes.
 */
type OpenQuote = { rfqId: string; marketId: string; uses: "YES" | "NO"; quantity: bigint; expiresAt: bigint; bid: boolean };
const openQuotes = new WeakMap<AgentContext, OpenQuote[]>();
const usesOf = (rfq: Rfq): "YES" | "NO" => (rfq.action === "SELL" ? (rfq.side === "YES" ? "NO" : "YES") : rfq.side);

/** The other open quotes that use up the same shares as an answer to this request would. */
function competing(ctx: AgentContext, rfq: Rfq, now: bigint): OpenQuote[] {
  const open = (openQuotes.get(ctx) ?? []).filter((q) => q.expiresAt > now);
  openQuotes.set(ctx, open);
  return open.filter((q) => q.rfqId !== rfq.rfqId && q.marketId === rfq.marketId && q.uses === usesOf(rfq));
}
const total = (quotes: readonly OpenQuote[]) => quotes.reduce((sum, q) => sum + q.quantity, 0n);

/** The maker's margin on a bid, the part of the shortfall it takes off the price, and the shortfall above which it does not bid. */
const BID_MARGIN_BPS = 300;
const SHORTFALL_DISCOUNT_BPS = 500n;
const MAX_SHORTFALL_BPS = 2000n;

/**
 * The price and the `minCost` of a bid for shares worth `worthBps`, or why there is none (spec O-57). The shortfall is what the
 * maker would lose on INVALID and on no other outcome: the price above the cost that moves, or what the pair cost below one
 * unit, whichever is less. `own` is what the maker holds of the other side; the shares pair with it and merge at once.
 * It is worked out at the price before the discount, where it is highest, so the bid is never too generous.
 */
export function bidFor(input: {
  quantity: string;
  worthBps: number;
  unit: bigint;
  seller: { held: bigint; cost: bigint };
  own: { held: bigint; cost: bigint };
}): { priceBps: number; minCost: bigint } | "NOT_HELD" | "SELLER_SHARES" | "NO_PRICE" | "SHORTFALL" {
  const { seller, own, unit } = input;
  const quantity = BigInt(input.quantity);
  if (own.held < quantity) return "NOT_HELD";
  if (seller.held < quantity) return "SELLER_SHARES";
  const termsAt = (priceBps: number) => saleTermsOf(seller, { quantity: input.quantity, priceBps: String(priceBps) }, unit);
  const highest = input.worthBps - BID_MARGIN_BPS;
  if (highest < 1) return "NO_PRICE";
  const { proceeds, costMoved } = termsAt(highest);
  const notional = quantity * unit;
  const belowPair = notional - (own.cost * quantity) / own.held - costMoved;
  const abovePrice = proceeds - costMoved;
  const least = belowPair < abovePrice ? belowPair : abovePrice;
  const shortfall = least > 0n ? least : 0n;
  if (shortfall * 10_000n > notional * MAX_SHORTFALL_BPS) return "SHORTFALL";
  const priceBps = highest - Number((shortfall * SHORTFALL_DISCOUNT_BPS + notional - 1n) / notional);
  if (priceBps < 1) return "NO_PRICE";
  return { priceBps, minCost: termsAt(priceBps).costMoved };
}

/** Reads both positions from the chain and prices a bid. Shares that another open quote uses are not counted twice. */
async function bidOn(ctx: AgentContext, rfq: Rfq, worthBps: number, now: bigint) {
  if (rfq.taker.toLowerCase() === ctx.account.address.toLowerCase()) return "OWN_REQUEST";
  const own = await holdingOf(ctx, rfq.marketId, ctx.account.address, usesOf(rfq));
  if (own.held < total(competing(ctx, rfq, now)) + BigInt(rfq.quantity)) return "NOT_HELD";
  const { unit } = collateralOf(ctx.deployment);
  const bid = bidFor({ quantity: rfq.quantity, worthBps, unit, own, seller: await holdingOf(ctx, rfq.marketId, rfq.taker, rfq.side) });
  if (typeof bid === "string") return bid;
  const free = await ctx.publicClient.readContract({ address: markets(ctx), abi: agentAbi.markets, functionName: "makerFree", args: [ctx.account.address] });
  return free < BigInt(rfq.quantity) * BigInt(bid.priceBps) * (unit / 10_000n) ? "NO_BALANCE" : bid;
}

/** What the maker deposits: 10 times the trader's quantity in whole units of the collateral (100, or 100,000,000 base units, on p2-alpha-1). */
export const workingBalanceOf = (deployment: AgentDeployment): bigint =>
  makerBalanceUnitsOf(deployment.params) * collateralOf(deployment).unit;

const actedOn = (ctx: AgentContext, action: string) => (ctx.state.data.acted[action] ??= []);
const markets = (ctx: AgentContext) => ctx.deployment.generation.markets as Hex;

/** The cursors of the maker's own `MakerDeposited` events and of every `QuoteFilled` (`state.chain.scans`). */
const DEPOSIT_SCAN = "maker.deposits";
const FILL_SCAN = "maker.fills";

/**
 * Whether the chain holds a deposit of this maker (the one working balance is deposited once, ever)
 * up to the confirmed block `upTo`: true once one is found, false once the scan has read up to
 * `upTo` without one, and undefined while the scan still lags it, when nothing can be said.
 */
async function depositOnChain(ctx: AgentContext, upTo: number): Promise<boolean | undefined> {
  const scan = await scanEvents(
    ctx,
    {
      key: DEPOSIT_SCAN,
      address: markets(ctx),
      abi: agentAbi.markets,
      eventName: "MakerDeposited",
      args: { maker: ctx.account.address },
      fact: () => "deposited",
    },
    { upTo },
  );
  return scan.found.size > 0 ? true : scan.complete ? false : undefined;
}

/** The markets this maker has a fill in: every `QuoteFilled` is read, but only the maker's own are kept. */
async function filledMarkets(ctx: AgentContext): Promise<string[]> {
  const me = ctx.account.address.toLowerCase();
  const scan = await scanEvents(ctx, {
    key: FILL_SCAN,
    address: markets(ctx),
    abi: agentAbi.markets,
    eventName: "QuoteFilled",
    fact: (args) => (String(args.maker).toLowerCase() === me ? String(args.marketId) : undefined),
  });
  return [...scan.found];
}

/** Where the deposit attempt is saved (`state.acted`, one JSON string): the nonce it was given and its hash. */
const DEPOSIT_ATTEMPT = "maker.deposit-attempt";
type Attempt = { nonce: number; hash?: Hex };
const RECEIPT_TIMEOUT_MS = 180_000;
const NONCE_POLL_MS = 500;
const DEPOSIT_GAS = 500_000n;
/** What a node says when a send repeats one that is still in its pool. */
const ALREADY_IN_POOL = /already known|underpriced|nonce too low|nonce provided .* is lower/i;

const readAttempt = (ctx: AgentContext): Attempt | undefined => {
  const raw = actedOn(ctx, DEPOSIT_ATTEMPT)[0];
  return raw === undefined ? undefined : (JSON.parse(raw) as Attempt);
};
async function saveAttempt(ctx: AgentContext, attempt: Attempt | undefined) {
  ctx.state.data.acted[DEPOSIT_ATTEMPT] = attempt === undefined ? [] : [JSON.stringify(attempt)];
  await ctx.state.save();
}
const nonceAt = (ctx: AgentContext, blockTag: "latest" | "pending") =>
  ctx.publicClient.getTransactionCount({ address: ctx.account.address, blockTag });
/** The wallet's transaction count as of the confirmed block `upTo`: the transactions that are in the blocks the events are read from. */
const confirmedNonce = (ctx: AgentContext, upTo: number) =>
  ctx.publicClient.getTransactionCount({ address: ctx.account.address, blockNumber: BigInt(Math.max(0, upTo)) });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Deposits the working balance once, by nonce. The deposit is sent with a nonce that is saved
 * first, so an unresolved send (a lost answer, a receipt that never came) is repeated with that same
 * nonce and can land at most once; a fresh nonce is used only after the saved one is mined by
 * something that was not the deposit. Every tick asks the chain for the `MakerDeposited` event first;
 * while that scan still lags the confirmed block the answer is unknown, and nothing is sent. The
 * nonce and the events are both read as of that confirmed block (the head less
 * `BLINK_LOG_CONFIRMATIONS`): a deposit that is mined above it is in neither, so it is never taken
 * for an attempt that was dropped, and no second deposit is sent for it. On a vault deployment a
 * new attempt is made only by a maker that holds the role and the working balance (see
 * `ensureRoleShares`). Returns whether the deposit is done (false: try again on a later tick).
 */
async function ensureDeposit(ctx: AgentContext): Promise<boolean> {
  const deposited = actedOn(ctx, DEPOSITED);
  if (deposited.length > 0) return true;
  let attempt = readAttempt(ctx);
  const upTo = await confirmedHead(ctx);
  const mined = attempt === undefined ? false : (await confirmedNonce(ctx, upTo)) > attempt.nonce;
  const onChain = await depositOnChain(ctx, upTo);
  if (onChain === undefined) return false;
  if (onChain) {
    deposited.push(workingBalanceOf(ctx.deployment).toString());
    await saveAttempt(ctx, undefined);
    ctx.log("deposit_reconciled", { attempted: attempt !== undefined });
    return true;
  }
  if (attempt && mined) {
    // The nonce is used and there is no deposit: the slot went to another transaction (or the deposit reverted).
    ctx.log("deposit_attempt_dropped", { nonce: attempt.nonce });
    await saveAttempt(ctx, undefined);
    attempt = undefined;
  }
  if (!attempt) {
    // Before anything is sent: the deposit has a fixed gas, so one that would revert is mined all the same.
    await ensureRoleShares(ctx, "maker", workingBalanceOf(ctx.deployment));
    // The approval is mined before the nonce is read, so it can never take the deposit's nonce.
    await send(ctx, "APPROVE_DEPOSIT", {
      address: collateralOf(ctx.deployment).address as Hex,
      abi: agentAbi.usd,
      functionName: "approve",
      args: [markets(ctx), workingBalanceOf(ctx.deployment)],
    });
    attempt = { nonce: await nonceAt(ctx, "pending") };
    await saveAttempt(ctx, attempt);
  } else {
    // A repeat would revert without the role. The attempt stays: an earlier send may still be in the pool.
    await refuseLeftOut(ctx, "maker");
  }
  try {
    const hash = await ctx.walletClient.writeContract({
      address: markets(ctx),
      abi: agentAbi.markets,
      functionName: "depositMaker",
      args: [workingBalanceOf(ctx.deployment)],
      nonce: attempt.nonce,
      // Fixed, so that no estimate is made: against the pool, a repeat would be simulated after the
      // deposit it repeats (the allowance already spent) and refused before it could be matched by nonce.
      gas: DEPOSIT_GAS,
    } as never);
    attempt = { ...attempt, hash };
    await saveAttempt(ctx, attempt);
  } catch (error) {
    // An earlier send with this nonce is still in the pool: wait for it instead of failing.
    if (!ALREADY_IN_POOL.test(String((error as Error).message))) throw error;
  }
  const deadline = Date.now() + RECEIPT_TIMEOUT_MS;
  while ((await nonceAt(ctx, "latest")) <= attempt.nonce) {
    if (Date.now() >= deadline) throw new Error("DEPOSIT_PENDING");
    await sleep(NONCE_POLL_MS);
  }
  const upToNow = await confirmedHead(ctx);
  const confirmed = (await confirmedNonce(ctx, upToNow)) > attempt.nonce;
  const landed = await depositOnChain(ctx, upToNow);
  // The scan has not reached the block of the deposit yet, or the transaction is above the confirmed
  // block: the next tick reconciles it from the saved attempt.
  if (landed === undefined || (!landed && !confirmed)) return false;
  if (!landed) {
    await saveAttempt(ctx, undefined);
    throw new Error("DEPOSIT_FAILED");
  }
  deposited.push(workingBalanceOf(ctx.deployment).toString());
  await saveAttempt(ctx, undefined);
  ctx.log("deposited", { micros: workingBalanceOf(ctx.deployment).toString(), ...(attempt.hash ? { txHash: attempt.hash } : {}) });
  return true;
}

type Rfq = Awaited<ReturnType<AgentContext["client"]["listRfqs"]>>["items"][number];

/** Signs and posts a quote for the RFQ, or says why not (the reason is logged). */
async function quote(ctx: AgentContext, rfq: Rfq): Promise<string> {
  const detail = await ctx.client.getMarket({ marketId: rfq.marketId });
  if (!detail.spec.ok) return "UNREADABLE_SPEC";
  const probabilityBps = await ctx.model.probabilityBps({
    marketId: BigInt(rfq.marketId),
    specHash: rfq.specHash as Hex,
    spec: detail.spec.spec,
  });
  if (probabilityBps === null) return "NO_VIEW";
  const now = (await ctx.publicClient.getBlock({ blockTag: "latest" })).timestamp;
  const expiresAt = [now + QUOTE_LIFETIME_SECONDS, BigInt(detail.market.closeAt)].reduce((a, b) => (b < a ? b : a));
  if (expiresAt - now < MIN_LIFETIME_SECONDS) return "CLOSING";
  // The price is the taker's price for the side it asked for: our probability of that side, plus the spread.
  const sideBps = rfq.side === "YES" ? probabilityBps : 10_000 - probabilityBps;
  const bid = rfq.action === "SELL" ? await bidOn(ctx, rfq, sideBps, now) : undefined;
  if (typeof bid === "string") return bid;
  if (!bid) {
    // An opening quote needs no shares of the maker, but it must not use up those that an open bid counts on.
    const others = competing(ctx, rfq, now);
    if (others.some((q) => q.bid) && (await holdingOf(ctx, rfq.marketId, ctx.account.address, usesOf(rfq))).held < total(others) + BigInt(rfq.quantity))
      return "SHARES_PROMISED";
  }
  const priceBps = bid ? bid.priceBps : Math.min(9999, Math.max(1, sideBps + HALF_SPREAD_BPS));
  const epoch = await ctx.publicClient.readContract({
    address: markets(ctx),
    abi: agentAbi.markets,
    functionName: "makerEpoch",
    args: [ctx.account.address],
  });
  const fields = {
    marketId: rfq.marketId,
    specHash: rfq.specHash,
    maker: ctx.account.address,
    taker: rfq.taker,
    side: rfq.side === "YES" ? ("0" as const) : ("1" as const),
    quantity: rfq.quantity,
    priceBps: String(priceBps),
    validAfter: now.toString(),
    expiresAt: expiresAt.toString(),
    nonce: BigInt("0x" + randomBytes(16).toString("hex")).toString(),
    epoch: epoch.toString(),
    ...(bid ? { action: "1" as const, minCost: bid.minCost.toString() } : {}),
  };
  const signature = await ctx.walletClient.signTypedData(quoteTypedData(fields, ctx.deployment));
  // Counted before it is sent: a lost answer can be a quote that is out. A second answer to one request takes the place of the first.
  openQuotes.set(ctx, [
    ...(openQuotes.get(ctx) ?? []).filter((q) => q.rfqId !== rfq.rfqId),
    { rfqId: rfq.rfqId, marketId: rfq.marketId, uses: usesOf(rfq), quantity: BigInt(rfq.quantity), expiresAt, bid: bid !== undefined },
  ]);
  await ctx.client.postQuote(rfq.rfqId, { quote: fields, signature });
  ctx.log("quote_posted", { rfqId: rfq.rfqId, marketId: rfq.marketId, side: rfq.side, priceBps, ...(bid ? { action: "SELL" } : {}) });
  return "";
}

export const maker: RoleTick = (ctx) =>
  withScanBudget(ctx, async () => {
    const deposited = await ensureDeposit(ctx);
    // Redeeming needs no working balance, so it goes on while the deposit is unknown.
    await redeemFinal(ctx, await filledMarkets(ctx), "maker.redeemed");
    // Without a known deposit nothing is quoted.
    if (!deposited) return;
    const seen = answered.get(ctx) ?? new Set<string>();
    answered.set(ctx, seen);
    for (const rfq of (await ctx.client.listRfqs()).items) {
      if (seen.has(rfq.rfqId)) continue;
      let skipped: string;
      try {
        skipped = await quote(ctx, rfq);
      } catch (error) {
        // Another quote of ours is there already, or the RFQ ended while we priced it: not a failure.
        // The index can also know a newer position of the seller than the bid was priced on.
        const passed =
          error instanceof BlinkApiError &&
          ((error.status === 409 && ["QUOTE_ALREADY_POSTED", "RFQ_CLOSED"].includes(error.body.code)) ||
            (rfq.action === "SELL" && error.body.code === "INVALID_QUOTE_TERMS"));
        if (!passed) throw error;
        skipped = error.body.code;
      }
      seen.add(rfq.rfqId);
      if (skipped) ctx.log("quote_skipped", { rfqId: rfq.rfqId, marketId: rfq.marketId, reason: skipped });
    }
  }, "maker");

/** Raises the maker epoch so that every quote still out is void; `main` calls it after SIGTERM. */
export async function makerStop(ctx: AgentContext) {
  await send(ctx, "INCREMENT_MAKER_EPOCH", {
    address: markets(ctx),
    abi: agentAbi.markets,
    functionName: "incrementMakerEpoch",
  });
  ctx.log("maker_epoch_raised");
}
