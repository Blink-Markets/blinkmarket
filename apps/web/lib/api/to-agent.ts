import type { AgentView, Asset, AttentionItem, Entry, PositionRow, PositionStatus, RoleRow, TradeRow } from "../../content/agent-view.ts";
import type { getAccount, getDeployment, getForecaster, listEveryMarket, listFills, listPositions } from "./reader.ts";
import { isMarketId } from "./reader.ts";
import { stateLabel, toLiveRows } from "./to-view.ts";

// Maps what the public API says about one address to what the agent dashboard draws.

type Account = Awaited<ReturnType<typeof getAccount>>;
type Positions = Awaited<ReturnType<typeof listPositions>>;
type Fills = Awaited<ReturnType<typeof listFills>>;
type Markets = Awaited<ReturnType<typeof listEveryMarket>>;
type Forecaster = Awaited<ReturnType<typeof getForecaster>>;
type Params = Pick<Awaited<ReturnType<typeof getDeployment>>, "roleExitCooldown" | "minRoleStake">;

const ORDER: Record<PositionStatus, number> = { claim: 0, waiting: 1, open: 2, finished: 3 };
const sum = (values: readonly string[]) => values.reduce((total, value) => total + BigInt(value), 0n).toString();

/** The market's page, built from a validated id, and its title. */
const linkOf = (marketId: string, market: Markets["items"][number] | undefined) => ({
  href: isMarketId(marketId) ? `/markets/live/?id=${marketId}` : null,
  title: market?.spec.ok ? market.spec.spec.title : `Market ${marketId}`,
});

/**
 * What the position cost, from its fills: shares come from nowhere else. The fills and the position are two reads, and
 * the oldest fills can be missing, so they count only when they add up to the shares held. Redeeming takes the shares
 * away, so there the list of fills has to be whole, and read after the positions.
 */
function toEntry(p: Positions["items"][number], fills: Fills["items"], more: boolean): Entry | null {
  const side = (name: "YES" | "NO") => {
    const own = fills.filter((f) => f.side === name);
    return { shares: BigInt(sum(own.map((f) => f.quantity))), cost: BigInt(sum(own.map((f) => f.costMicros))) };
  };
  const yes = side("YES");
  const no = side("NO");
  const redeemed = p.yesShares === "0" && p.noShares === "0";
  if (redeemed ? more || fills.length === 0 : yes.shares !== BigInt(p.yesShares) || no.shares !== BigInt(p.noShares)) return null;
  const price = ({ shares, cost }: typeof yes) => (shares === 0n ? null : (cost / shares).toString());
  return { cost: (yes.cost + no.cost).toString(), fees: sum(fills.map((f) => f.feeMicros)), yesPrice: price(yes), noPrice: price(no) };
}

function toPosition(p: Positions["items"][number], market: Markets["items"][number] | undefined, entry: Entry | null, unit: bigint, readAt: number): PositionRow {
  // The position and the list are two reads: the state comes from the position, the title and the close from the list.
  const closeAt = market?.market.closeAt ?? null;
  const yes = BigInt(p.yesShares);
  const no = BigInt(p.noShares);
  let status: PositionStatus;
  let amount: string;
  if (yes + no === 0n) {
    // Redeeming takes the shares away and leaves what it paid.
    status = "finished";
    amount = p.redeemedPayoutMicros;
  } else if (p.payoutMicros !== null) {
    status = p.payoutMicros === "0" ? "finished" : "claim";
    amount = p.payoutMicros;
  } else {
    status = p.marketState === "OPEN" && (closeAt === null || readAt < closeAt) ? "open" : "waiting";
    // An INVALID market refunds what the shares cost, where the deployment keeps it: for both sides together that can be more.
    const wins = (yes > no ? yes : no) * unit;
    const cost = BigInt(p.costMicros ?? "0");
    amount = (wins > cost ? wins : cost).toString();
  }
  return {
    marketId: p.marketId,
    ...linkOf(p.marketId, market),
    // A market that was not read may have reached its close: the contract calls it OPEN until a result is proposed.
    state: closeAt === null && p.marketState === "OPEN" ? "Open or closed: its close was not read" : stateLabel({ state: p.marketState, finalOutcome: p.finalOutcome, closeAt: closeAt ?? Infinity }, readAt),
    status,
    yes: p.yesShares,
    no: p.noShares,
    amount,
    entry,
    result: entry === null || status === "open" || status === "waiting" ? null : (BigInt(amount) - BigInt(entry.cost) - BigInt(entry.fees)).toString(),
    closeAt,
  };
}

function toResult(rows: readonly PositionRow[]): AgentView["result"] {
  const final = rows.filter((r) => r.status === "claim" || r.status === "finished");
  const results = final.flatMap((r) => (r.result === null ? [] : [r.result]));
  if (final.length === 0) return null;
  return { total: sum(results), markets: results.length, gains: results.filter((r) => BigInt(r) > 0n).length, uncounted: final.length - results.length };
}

/** The roles the address holds or still has a stake in. A juror stakes tokens instead, which `juror` has. */
function toRoles(roles: Account["roles"]): RoleRow[] {
  return Object.entries(roles).flatMap(([role, r]): RoleRow[] => {
    if (role === "JUROR" || (!r.active && r.stakeMicros === "0")) return [];
    return [{
      role: role.charAt(0) + role.slice(1).toLowerCase(),
      stake: r.stakeMicros,
      state: r.hasRole ? "active" : r.active ? "short" : "leaving",
      leavingSince: r.active ? null : r.exitRequestedAt,
      credit: r.credit,
      obligations: r.openObligations,
    }];
  });
}

function toJuror(juror: Account["juror"]): AgentView["juror"] {
  if (juror === null || (juror.staked === "0" && juror.pendingUnstake === "0" && juror.openVotes === 0 && juror.rewardsOwed === "0")) return null;
  return {
    staked: juror.staked,
    unstaking: juror.pendingUnstake,
    unstakeReadyAt: juror.unstakeReadyAt,
    openVotes: juror.openVotes,
    owed: juror.rewardsOwed,
  };
}

/**
 * What the agent can act on, as far as the account and its positions show it. Open votes come first: a vote is open from
 * its commit until it is settled, so one may have to be revealed before a deadline, and one in a finished dispute can be
 * settled; the account answer does not say which. Each wait is over from its last second on, as in the deployed
 * contracts: BlinkRegistry.withdrawRole also needs no open duty, BlinkJurors.withdrawUnstaked no open vote.
 */
function toAttention(rows: readonly PositionRow[], roles: readonly RoleRow[], juror: AgentView["juror"], { roleExitCooldown, minRoleStake }: Params, readAt: number): AttentionItem[] {
  const owed: Extract<AttentionItem, { amount: string }>[] = [];
  for (const { status, marketId, href, title, amount } of rows) if (status === "claim") owed.push({ kind: "redeem", marketId, href, title, amount });
  if (juror !== null && juror.owed !== "0") owed.push({ kind: "rewards", amount: juror.owed });
  for (const { role, stake, state, leavingSince, obligations } of roles)
    if (state === "leaving" && leavingSince !== null && readAt >= leavingSince + roleExitCooldown && obligations === 0) owed.push({ kind: "withdraw", role, amount: stake });
  // Amounts of the asset compare with each other; what jurors stake may be another token, with no price here.
  owed.sort((a, b) => (BigInt(a.amount) < BigInt(b.amount) ? 1 : BigInt(a.amount) > BigInt(b.amount) ? -1 : 0));
  const items: AttentionItem[] = [];
  if (juror !== null && juror.openVotes > 0) items.push({ kind: "votes", votes: juror.openVotes });
  items.push(...owed);
  if (juror !== null && juror.unstaking !== "0" && readAt >= juror.unstakeReadyAt && juror.openVotes === 0) items.push({ kind: "tokens", amount: juror.unstaking });
  for (const { role, stake, state } of roles) if (state === "short") items.push({ kind: "short", role, amount: stake, minimum: minRoleStake });
  return items;
}

/** `readAt` (unix seconds) is when the reads began. */
export function toAgentView(read: Params & { asset: Asset; jurorAsset: Asset; account: Account; positions: Positions; fills: Fills; markets: Markets; forecaster: Forecaster }, readAt: number): AgentView {
  const { asset, jurorAsset, account, positions, fills, markets, forecaster } = read;
  const address = account.address.toLowerCase();
  // What a winning share pays: one whole collateral token.
  const unit = 10n ** BigInt(asset.decimals);
  const byId = new Map(markets.items.map((item) => [item.market.marketId, item]));
  const fillsOf = new Map<string, Fills["items"]>();
  for (const f of fills.items) fillsOf.set(f.marketId, [...(fillsOf.get(f.marketId) ?? []), f]);
  const rows = positions.items
    .map((p) => toPosition(p, byId.get(p.marketId), toEntry(p, fillsOf.get(p.marketId) ?? [], fills.more), unit, readAt))
    // Newest market first within a status.
    .sort((a, b) => ORDER[a.status] - ORDER[b.status] || (BigInt(a.marketId) < BigInt(b.marketId) ? 1 : -1));
  const roles = toRoles(account.roles);
  const juror = toJuror(account.juror);
  return {
    address,
    readAt,
    asset,
    jurorAsset,
    stale: account.index.stale || positions.stale || fills.stale || markets.stale,
    attention: toAttention(rows, roles, juror, read, readAt),
    positions: rows,
    trades: fills.items.map((f): TradeRow => ({
      digest: f.digest,
      ...linkOf(f.marketId, byId.get(f.marketId)),
      role: f.role === "TAKER" ? "Taker" : "Maker",
      side: f.side,
      quantity: f.quantity,
      price: ((unit * BigInt(f.priceBps)) / 10_000n).toString(),
      cost: f.costMicros,
      fee: f.feeMicros,
      at: f.filledAt,
      txHash: f.txHash,
    })),
    created: toLiveRows(markets.items.filter((item) => item.market.creator.toLowerCase() === address), readAt).map((row) => ({
      marketId: row.id,
      href: row.href,
      title: row.title,
      state: row.state,
      open: row.group === "open",
      traded: byId.get(row.id)!.market.mintedPairs,
      cap: byId.get(row.id)!.market.maxPairs,
      closeAt: byId.get(row.id)!.market.closeAt,
    })),
    roles,
    stake: sum(roles.map((r) => r.stake)),
    claimable: sum(rows.filter((r) => r.status === "claim").map((r) => r.amount)),
    result: toResult(rows),
    juror,
    forecasts: forecaster === null || forecaster.n === 0 ? null : { scored: forecaster.n, meanBrier: forecaster.meanBrier },
    incomplete: positions.more || fills.more || markets.more,
  };
}
