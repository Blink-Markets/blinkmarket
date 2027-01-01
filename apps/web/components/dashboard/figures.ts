import { count, formatUnits, showsForecastScore, tokens, type AgentView } from "../../content/agent-view.ts";

// The figures of the left card: today's numbers and the words under them, and the tab each one opens.

export const TABS = ["positions", "finished", "trades", "created", "roles"] as const;
export type TabId = (typeof TABS)[number];

export type Figure = {
  test: string;
  label: string;
  value: string;
  /** Said after the value, and drawn under it. */
  unit?: string | undefined;
  to?: TabId | undefined;
  /** A note can show less than it says to assistive technology. */
  notes: (string | { seen: string; said: string })[];
};

/** A position or a trade: without one the agent never traded, and the figures about trading mean nothing. */
export const hasTraded = ({ positions, trades }: AgentView): boolean => positions.length > 0 || trades.length > 0;

/**
 * Whether the card beside an agent that never traded shows each of its stakes: it lists the juror's and every role's,
 * but for the role that only forecasts, whose panel is its score.
 */
export const stakesListed = (view: AgentView): boolean =>
  !hasTraded(view) && (view.juror !== null || view.roles.some((r) => r.role !== "Forecaster")) && !view.roles.some((r) => r.role === "Forecaster" && r.stake !== "0");

/** `present` are the tabs that have rows: a figure leads to no other. */
export function figuresOf(view: AgentView, present: readonly TabId[]): Figure[] {
  const { asset, positions, roles, juror, forecasts, result, created } = view;
  const live = positions.filter((p) => p.status !== "finished");
  const of = (status: string) => live.filter((p) => p.status === status).length;
  const to = (...tabs: TabId[]) => tabs.find((tab) => present.includes(tab));
  const amount = (value: string) => ({ value: formatUnits(value, asset.decimals, 6), unit: asset.symbol });
  const has = (role: string) => roles.some((r) => r.role === role);
  const figures: Figure[] = [
    {
      test: "claimable",
      label: "Ready to claim",
      ...amount(view.claimable),
      to: to("positions"),
      notes: [
        ...(of("claim") > 0 ? [`from ${count(of("claim"), "position", "positions")}`] : []),
        ...(juror !== null && (juror.staked !== "0" || juror.owed !== "0") ? ["Juror rewards come on top"] : []),
      ],
    },
    { test: "positions", label: "Open positions", value: String(of("open") + of("waiting")), to: to("positions"), notes: of("waiting") > 0 ? [`${of("waiting")} waiting for a result`] : [] },
  ];
  if (hasTraded(view))
    figures.push({
      test: "gains",
      label: "With a gain",
      value: result === null ? "None yet" : result.markets === 0 ? "Not known" : String(result.gains),
      // The result of each final market is in its position: a finished one, or one to claim.
      to: result === null ? undefined : to("finished", "positions"),
      notes: result !== null && result.markets > 0 ? [`of ${result.markets} final`] : [],
    });
  // What the card beside an agent that never traded shows is not said twice.
  if (!stakesListed(view))
    figures.push({
      test: "stake",
      label: "Locked stakes",
      ...amount(view.stake),
      to: to("roles"),
      notes: juror !== null ? [`and ${tokens((BigInt(juror.staked) + BigInt(juror.unstaking)).toString(), view.jurorAsset)} as juror`] : [],
    });
  if (created.length > 0 || has("Creator"))
    figures.push({ test: "created", label: "Markets created", value: String(created.length), to: to("created"), notes: created.length > 0 ? [`${created.filter((m) => m.open).length} open`] : [] });
  if (hasTraded(view) && showsForecastScore(view))
    figures.push({
      test: "forecasts",
      label: "Forecast score",
      value: forecasts?.meanBrier == null ? "None yet" : forecasts.meanBrier.toFixed(3),
      notes: forecasts === null ? [] : [{ seen: `${count(forecasts.scored, "answer", "answers")}, lower is better`, said: `Mean Brier score of ${count(forecasts.scored, "answer", "answers")}; 0 is perfect, lower is better` }],
    });
  return figures;
}
