// What the agent dashboard draws from, and the words and numbers it writes. Like market-view.ts it imports
// nothing from the schemas package or the validation library, so the page renders before they are loaded.

/** What the deployment counts in. It is read from the API: one deployment has 6 decimals and another 18. */
export type Asset = { symbol: string; decimals: number };
const BLINK_TOKEN: Asset = { symbol: "BlinkToken", decimals: 18 };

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
  /** Unix seconds; null when the market was not read. */
  closeAt: number | null;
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

export type AgentView = {
  address: string;
  /** When the page read the API, in unix seconds on the visitor's clock. */
  readAt: number;
  asset: Asset;
  /** The index was behind the chain when it answered. */
  stale: boolean;
  positions: PositionRow[];
  created: CreatedRow[];
  roles: RoleRow[];
  /** Sum of the role stakes, in base units of the asset. */
  stake: string;
  /** Sum of what redeeming pays now, in base units of the asset. */
  claimable: string;
  /**
   * Null for an address that never staked as a juror and is owed nothing. `owed` counts up to the juror's last stake
   * change or claim: what has built up since is not in it.
   */
  juror: { staked: string; unstaking: string; unstakeReadyAt: number; openVotes: number; owed: string } | null;
  /** Null without a scored forecast. */
  forecasts: { scored: number; meanBrier: number | null } | null;
  /** There are more positions, or more markets, than the page reads. */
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
export const tokens = (value: string): string => `${formatUnits(value, BLINK_TOKEN.decimals, 2)} ${BLINK_TOKEN.symbol}`;

/** The shares of a position: "4 YES", or both sides when it holds both. Redeeming takes them away. */
export function holding({ yes, no }: Pick<PositionRow, "yes" | "no">): string {
  const sides = [...(yes === "0" ? [] : [`${formatUnits(yes, 0)} YES`]), ...(no === "0" ? [] : [`${formatUnits(no, 0)} NO`])];
  return sides.length === 0 ? "Redeemed" : sides.join(" + ");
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
