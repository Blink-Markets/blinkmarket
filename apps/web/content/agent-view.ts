// What the agent dashboard draws from, and the words and numbers it writes. Like market-view.ts it imports
// nothing from the schemas package or the validation library, so the page renders before they are loaded.

/** What the deployment counts in. It is read from the API: one deployment has 6 decimals and another 18. */
export type Asset = { symbol: string; decimals: number };

import { formatUnixUtc } from "./market-view.ts";

/** A wallet address as a person may paste it: any letter case. */
export const isAddress = (value: string): boolean => /^0x[0-9a-fA-F]{40}$/.test(value);

/** What is to be done about a position, in the order the page lists them. */
export type PositionStatus =
  /** Final, and redeeming pays something. */
  | "claim"
  /** Trading has ended and the result is not final. */
  | "waiting"
  /** Still trading. */
  | "open"
  /** Final and paid, or final with nothing to pay. */
  | "finished";

/** What an account paid for a position, summed over its fills, in base units of the asset. */
export type Entry = {
  /** Without the fees. */
  cost: string;
  fees: string;
  /** The average price of one share of a side; null for a side it never bought. */
  yesPrice: string | null;
  noPrice: string | null;
};

export type PositionRow = {
  marketId: string;
  /** The market page, built from a validated id; null when the id is not a market id. */
  href: string | null;
  title: string;
  state: string;
  status: PositionStatus;
  /** Whole shares. Both are "0" once the position was redeemed. */
  yes: string;
  no: string;
  /** In base units of the asset: what redeeming pays now, what it paid, or, before the result, the most it can pay. */
  amount: string;
  /** Null when the trades that were read do not add up to the position: then nothing is said about its price or result. */
  entry: Entry | null;
  /** What it paid or pays, less its cost and fees. Below zero for a loss; null before the result, or without an entry. */
  result: string | null;
  /** Unix seconds; null when the market was not read. */
  closeAt: number | null;
};

export type TradeRow = {
  digest: string;
  href: string | null;
  title: string;
  role: "Taker" | "Maker";
  /** The shares the agent got. */
  side: "YES" | "NO";
  quantity: string;
  /** Of one share, the cost of all of them without the fee, and the fee, in base units of the asset. */
  price: string;
  cost: string;
  fee: string;
  /** Unix seconds. */
  at: number;
  txHash: string;
};

export type CreatedRow = {
  marketId: string;
  href: string | null;
  title: string;
  state: string;
  open: boolean;
  /** Sets traded, and the most the market allows. */
  traded: string;
  cap: string;
  closeAt: number;
};

export type RoleRow = {
  role: string;
  /** In base units of the asset. */
  stake: string;
  /** Active; leaving; or staked too little for the role after a slash. */
  state: "active" | "leaving" | "short";
  /** Unix seconds; only for a role that is leaving. */
  leavingSince: number | null;
  credit: number;
  obligations: number;
};

/**
 * Something for the agent to do. `amount` is in base units of the asset; for "tokens" it is in those of `jurorAsset`. A "short" role
 * has less than `minimum` staked and cannot be used. "votes" are the open ones, which are to be checked: the API does not
 * say whether one waits to be revealed, can be settled or waits for its dispute.
 */
export type AttentionItem =
  | { kind: "redeem"; marketId: string; href: string | null; title: string; amount: string }
  | { kind: "rewards" | "tokens"; amount: string }
  | { kind: "withdraw"; role: string; amount: string }
  | { kind: "short"; role: string; amount: string; minimum: string }
  | { kind: "votes"; votes: number };

export type AgentView = {
  address: string;
  /** When the page read the API, in unix seconds on the visitor's clock. */
  readAt: number;
  asset: Asset;
  /** What jurors stake: BlinkToken, or the asset on a deployment with a collateral vault. */
  jurorAsset: Asset;
  /** The index was behind the chain when it answered. */
  stale: boolean;
  /** Open votes first, as one may have a deadline; then the amounts of the asset, largest first; then the rest. */
  attention: AttentionItem[];
  positions: PositionRow[];
  /** Newest first. */
  trades: TradeRow[];
  created: CreatedRow[];
  roles: RoleRow[];
  /** Sum of the role stakes, in base units of the asset. */
  stake: string;
  /** Sum of what redeeming pays now, in base units of the asset. */
  claimable: string;
  /**
   * The results of the final markets added up; null when no market is final. `gains` of the `markets` ended above zero,
   * and `uncounted` more are final but have no known entry or close.
   */
  result: { total: string; markets: number; gains: number; uncounted: number } | null;
  /**
   * Null for an address with no juror stake, open vote or settled reward. `owed` counts up to the juror's last stake
   * change or claim: what has built up since is not in it.
   */
  juror: { staked: string; unstaking: string; unstakeReadyAt: number; openVotes: number; owed: string } | null;
  /** Null without a scored forecast. */
  forecasts: { scored: number; meanBrier: number | null } | null;
  /** There are more positions, trades or markets than the page reads. */
  incomplete: boolean;
};

/**
 * Base units as a decimal text with thousands separators, cut (never rounded up) after `places` digits, and with
 * no zeros at the end. An amount that is not zero but too small to show is "<0.01", never "0".
 */
export function formatUnits(value: string, decimals: number, places = decimals): string {
  const units = BigInt(value);
  const one = 10n ** BigInt(decimals);
  const whole = (units / one).toString().replace(/\B(?=(\d{3})+$)/g, ",");
  const rest = (units % one).toString().padStart(decimals, "0").slice(0, places).replace(/0+$/, "");
  if (rest !== "") return `${whole}.${rest}`;
  return units !== 0n && whole === "0" ? `<0.${"0".repeat(places - 1)}1` : whole;
}

/** An amount of the asset, to at most six places: all of them for bUSD. */
export const money = (value: string, { symbol, decimals }: Asset): string => `${formatUnits(value, decimals, 6)} ${symbol}`;
/** A gain or a loss, with its sign. */
export function signedMoney(value: string, asset: Asset): string {
  const units = BigInt(value);
  if (units === 0n) return money("0", asset);
  return units < 0n ? `−${money((-units).toString(), asset)}` : `+${money(value, asset)}`;
}
/** A juror's stake, to at most two places. */
export const tokens = (value: string, { symbol, decimals }: Asset): string => `${formatUnits(value, decimals, 2)} ${symbol}`;

/** The shares of a position: "4 YES", or both sides when it holds both. Redeeming takes them away. */
export function holding({ yes, no }: Pick<PositionRow, "yes" | "no">): string {
  const sides = [...(yes === "0" ? [] : [`${formatUnits(yes, 0)} YES`]), ...(no === "0" ? [] : [`${formatUnits(no, 0)} NO`])];
  return sides.length === 0 ? "Redeemed" : sides.join(" + ");
}

/** The average price of a share: "0.62 bUSD", or one for each side when both were bought. */
export function entryPrice({ yesPrice, noPrice }: Entry, asset: Asset): string {
  if (yesPrice !== null && noPrice !== null) return `YES ${money(yesPrice, asset)}, NO ${money(noPrice, asset)}`;
  return money(yesPrice ?? noPrice ?? "0", asset);
}

/**
 * A price of a share as a row shows it: to at most three decimals, and without the unit, which the row says on the right.
 * One that would round to nothing or to a whole token says which side of it it is on.
 */
export function priceWords(price: string, { decimals }: Asset): string {
  const units = BigInt(price);
  const one = 10n ** BigInt(decimals);
  const thousandths = (units * 1000n + one / 2n) / one;
  if (thousandths === 0n && units > 0n) return "<0.001";
  if (thousandths === 1000n && units < one) return ">0.999";
  return formatUnits((thousandths * (one / 1000n)).toString(), decimals);
}
/** The entry price of a position as a row shows it (priceWords); `entryPrice` has it in full. */
export function entryWords({ yesPrice, noPrice }: Entry, asset: Asset): string {
  if (yesPrice !== null && noPrice !== null) return `YES ${priceWords(yesPrice, asset)}, NO ${priceWords(noPrice, asset)}`;
  return priceWords(yesPrice ?? noPrice ?? "0", asset);
}

/** "2.48 bUSD + 0.02 bUSD fee"; a side that pays no fee has none to show. */
export const costWords = (cost: string, fee: string, asset: Asset): string =>
  fee === "0" ? money(cost, asset) : `${money(cost, asset)} + ${money(fee, asset)} fee`;

/** One line of "Needs attention". The page links the market's title after a "redeem" line. */
export function attentionWords(item: AttentionItem, { asset, jurorAsset }: Pick<AgentView, "asset" | "jurorAsset">): string {
  switch (item.kind) {
    case "redeem":
      return `${money(item.amount, asset)} to redeem in`;
    case "rewards":
      return `At least ${money(item.amount, asset)} of juror rewards to claim`;
    case "withdraw":
      return `${money(item.amount, asset)} of ${item.role} stake ready to withdraw`;
    case "tokens":
      return `${tokens(item.amount, jurorAsset)} of juror stake ready to withdraw`;
    case "votes":
      return `${item.votes} open juror ${item.votes === 1 ? "vote" : "votes"}: the agent should check ${item.votes === 1 ? "it" : "them"} now. A vote may have to be revealed before a deadline, and one in a finished dispute can be settled`;
    case "short":
      return `${item.role} stake is ${money(item.amount, asset)}, below the minimum of ${money(item.minimum, asset)}: the role cannot be used until the agent adds to it`;
  }
}

/** What a position's amount means. */
export function amountWords({ status, amount, yes, no }: Pick<PositionRow, "status" | "amount" | "yes" | "no">, asset: Asset): string {
  switch (status) {
    case "claim":
      return `${money(amount, asset)} ready to claim`;
    case "waiting":
    case "open":
      return `Pays up to ${money(amount, asset)}`;
    case "finished":
      // Shares of the losing side stay in the wallet: there is no reason to redeem them.
      if (yes !== "0" || no !== "0") return "Pays nothing";
      return amount === "0" ? "Paid nothing" : `Paid ${money(amount, asset)}`;
  }
}

// The trading result added up by market close: what the dashboard's line is drawn from and what its total says.
// Amounts stay whole numbers in base units, so that nothing is lost at 18 decimals.

/** The markets that closed in one second. */
export type Step = {
  /** Unix seconds. */
  at: number;
  /** The result of all markets up to here, and of these alone, in base units of the asset. */
  total: string;
  change: string;
  markets: number;
  /** The title of the first of them. */
  title: string;
};

export type ResultSeries = {
  steps: Step[];
  total: string;
  /** The final markets in the line, and those of them that ended above zero. */
  counted: number;
  gains: number;
  /** Final markets of any time that are in no line: their trades were not all read, or their close was not or is no time a date can write. */
  uncounted: number;
};

/** Whether a date can write this moment: the API sets no maximum for a time, and a Date and four digits of a year have one. */
export const isWritable = (seconds: number): boolean => formatUnixUtc(seconds) !== null;

/** The final markets that closed at `from` (unix seconds) or later, in the order they closed. */
export function resultSeries(rows: readonly PositionRow[], from = 0): ResultSeries {
  const final = rows.filter((r) => r.status === "claim" || r.status === "finished");
  const known = final.flatMap((r) => (r.result === null || r.closeAt === null || !isWritable(r.closeAt) ? [] : [{ at: r.closeAt, result: BigInt(r.result), title: r.title, id: BigInt(r.marketId) }]));
  const inRange = known.filter((r) => r.at >= from).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  const steps: Step[] = [];
  let total = 0n;
  for (const { at, result, title } of inRange) {
    total += result;
    const last = steps.at(-1);
    if (last?.at === at) Object.assign(last, { total: total.toString(), change: (BigInt(last.change) + result).toString(), markets: last.markets + 1 });
    else steps.push({ at, total: total.toString(), change: result.toString(), markets: 1, title });
  }
  return { steps, total: total.toString(), counted: inRange.length, gains: inRange.filter((r) => r.result > 0n).length, uncounted: final.length - known.length };
}

export const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
/** A moment in full, as the page writes it. */
export const timeWords = (seconds: number): string => formatUnixUtc(seconds) ?? "Not available";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** The day of a moment, in UTC: "29 Dec". The full time is said beside it. */
export function dayWords(seconds: number): string {
  if (!isWritable(seconds)) return "Not available";
  const day = new Date(seconds * 1000);
  return `${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]}`;
}

/** How a market's close stands to the moment the page read it: "closes in 7 h", or "closed 29 Dec". */
export function closeWords(closeAt: number, readAt: number): string {
  if (!isWritable(closeAt)) return "close time not available";
  const left = closeAt - readAt;
  if (left <= 0) return `closed ${dayWords(closeAt)}`;
  if (left < 3600) return `closes in ${Math.max(1, Math.floor(left / 60))} min`;
  if (left < 86_400) return `closes in ${Math.round(left / 3600)} h`;
  return `closes in ${Math.round(left / 86_400)} d`;
}

/**
 * Whether the page speaks of a forecast score: there is a scored forecast, or the agent holds a role that forecasts
 * (FORECASTER on p2-alpha-1, TRADER on the contracts after it). Role names are those the answer lists.
 */
export const showsForecastScore = ({ forecasts, roles }: Pick<AgentView, "forecasts" | "roles">): boolean =>
  forecasts !== null || roles.some(({ role }) => role === "Forecaster" || role === "Trader");

export function roleWords({ state, leavingSince, obligations }: RoleRow): string {
  const status =
    state === "active" ? "Active" : state === "short" ? "Stake below the minimum" : leavingSince === null ? "Leaving" : `Leaving since ${timeWords(leavingSince)}`;
  return obligations === 0 ? status : `${status}, ${count(obligations, "open duty", "open duties")}`;
}

/** A juror's open votes, and the tokens on their way out with what they still wait for. */
export function jurorWords({ juror, jurorAsset, readAt }: Pick<AgentView, "jurorAsset" | "readAt"> & { juror: NonNullable<AgentView["juror"]> }): string {
  const votes = count(juror.openVotes, "open vote", "open votes");
  if (juror.unstaking === "0") return votes;
  const wait = `the wait ${juror.unstakeReadyAt <= readAt ? "ended" : "ends"} ${timeWords(juror.unstakeReadyAt)}`;
  return `${votes}, ${tokens(juror.unstaking, jurorAsset)} leaving: ${wait}${juror.openVotes > 0 ? ", and the open votes must be settled too" : ""}`;
}

/** The API counts rewards up to the juror's last stake change or claim, so this is never what a claim would pay. */
export const rewardsWords = (owed: string, asset: Asset): string =>
  `At least ${money(owed, asset)}. More builds up while tokens are staked: ask the agent for the exact amount.`;
