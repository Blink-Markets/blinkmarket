import type { AgentView, Asset, PositionRow, PositionStatus, RoleRow } from "../../content/agent-view.ts";
import type { getAccount, getForecaster, listEveryMarket, listPositions } from "./reader.ts";
import { isMarketId } from "./reader.ts";
import { stateLabel, toLiveRows } from "./to-view.ts";

// Maps what the public API says about one address to what the agent dashboard draws.

type Account = Awaited<ReturnType<typeof getAccount>>;
type Positions = Awaited<ReturnType<typeof listPositions>>;
type Markets = Awaited<ReturnType<typeof listEveryMarket>>;
type Forecaster = Awaited<ReturnType<typeof getForecaster>>;

const ORDER: Record<PositionStatus, number> = { claim: 0, waiting: 1, open: 2, finished: 3 };
const sum = (values: readonly string[]) => values.reduce((total, value) => total + BigInt(value), 0n).toString();

function toPosition(p: Positions["items"][number], market: Markets["items"][number] | undefined, unit: bigint, readAt: number): PositionRow {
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
    href: isMarketId(p.marketId) ? `/markets/live/?id=${p.marketId}` : null,
    title: market?.spec.ok ? market.spec.spec.title : `Market ${p.marketId}`,
    // A market that was not read may have reached its close: the contract calls it OPEN until a result is proposed.
    state: closeAt === null && p.marketState === "OPEN" ? "Open or closed: its close was not read" : stateLabel({ state: p.marketState, finalOutcome: p.finalOutcome, closeAt: closeAt ?? Infinity }, readAt),
    status,
    yes: p.yesShares,
    no: p.noShares,
    amount,
    closeAt,
  };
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

/** `readAt` (unix seconds) is when the reads began. */
export function toAgentView(read: { asset: Asset; account: Account; positions: Positions; markets: Markets; forecaster: Forecaster }, readAt: number): AgentView {
  const { asset, account, positions, markets, forecaster } = read;
  const address = account.address.toLowerCase();
  // What a winning share pays: one whole collateral token.
  const unit = 10n ** BigInt(asset.decimals);
  const byId = new Map(markets.items.map((item) => [item.market.marketId, item]));
  const rows = positions.items
    .map((p) => toPosition(p, byId.get(p.marketId), unit, readAt))
    // Newest market first within a status.
    .sort((a, b) => ORDER[a.status] - ORDER[b.status] || (BigInt(a.marketId) < BigInt(b.marketId) ? 1 : -1));
  const roles = toRoles(account.roles);
  return {
    address,
    readAt,
    asset,
    stale: account.index.stale || positions.stale || markets.stale,
    positions: rows,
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
    juror: toJuror(account.juror),
    forecasts: forecaster === null || forecaster.n === 0 ? null : { scored: forecaster.n, meanBrier: forecaster.meanBrier },
    incomplete: positions.more || markets.more,
  };
}
