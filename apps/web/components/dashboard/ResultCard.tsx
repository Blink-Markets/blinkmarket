"use client";

import { useState } from "react";
import { count, jurorWords, money, resultSeries, rewardsWords, roleWords, showsForecastScore, signedMoney, timeWords, tokens, type AgentView } from "../../content/agent-view.ts";
import { hasTraded, stakesListed } from "./figures.ts";
import { ResultChart } from "./ResultChart";
import styles from "./ResultCard.module.css";

/** The times the line can be drawn over, and what each says it takes in. */
const RANGES = [
  { name: "1D", span: 86_400, words: "Markets that closed in the past day" },
  { name: "1W", span: 7 * 86_400, words: "Markets that closed in the past week" },
  { name: "All", span: null, words: "All final markets" },
] as const;

/** Whether the right card has anything to say of an agent that never traded. */
export const hasRolePanels = ({ juror, forecasts, roles }: AgentView): boolean => juror !== null || forecasts !== null || roles.length > 0;

/** The right card: the trading result of an agent that trades, else what its roles have. */
export function ResultCard({ view, enter }: { view: AgentView; enter: boolean }) {
  return (
    <section className={styles.card} data-testid="agent-result" data-enter={enter ? "" : undefined}>
      {hasTraded(view) ? <Trading view={view} enter={enter} /> : <Held view={view} />}
    </section>
  );
}

function Trading({ view, enter }: { view: AgentView; enter: boolean }) {
  const { asset, readAt } = view;
  const [range, setRange] = useState(2);
  // The line is drawn again for a range that was just picked, and not for an answer that a Refresh brought.
  const [picked, setPicked] = useState<AgentView | null>(null);
  // The close the crosshair is on, in unix seconds: a Refresh can bring closes before it.
  const [at, setAt] = useState<number | null>(null);

  const ever = resultSeries(view.positions);
  const { span, words } = RANGES[range]!;
  const series = span === null ? ever : resultSeries(view.positions, readAt - span);
  const { steps } = series;
  const on = steps.findIndex((step) => step.at === at);
  // A close that is no longer in the line is let go, so that it does not come back by itself.
  if (at !== null && on < 0) setAt(null);
  const chosen = steps[on];
  const label = <h2 className={`mono ${styles.label}`}>Trading result after fees</h2>;
  const missing = ever.uncounted > 0 && (
    <p className={styles.missing} data-testid="agent-uncounted">{count(ever.uncounted, "final market", "final markets")} not counted: not all trades or closes could be read</p>
  );

  if (ever.counted === 0)
    return (
      <>
        {label}
        {ever.uncounted === 0 ? (
          <p className={styles.sub}>No final market yet.</p>
        ) : (
          <>
            <p className={styles.total} data-testid="agent-total">Not known</p>
            {missing}
          </>
        )}
      </>
    );

  const end = Math.max(readAt, ever.steps.at(-1)!.at);
  // All of it begins a little before the first close, so that the first step is seen.
  const first = ever.steps[0]!.at;
  const start = span === null ? first - Math.max(3600, Math.round((end - first) * 0.04)) : readAt - span;
  const stepWords = (i: number) => {
    const step = steps[i]!;
    return `closed ${timeWords(step.at)}, ${step.markets > 1 ? `${step.markets} markets` : step.title}, ${signedMoney(step.change, asset)}: ${signedMoney(step.total, asset)} in all`;
  };
  const total = signedMoney(chosen?.total ?? series.total, asset);

  return (
    <>
      <div className={styles.head}>
        <div className={styles.headline}>
          {label}
          <p className={styles.total} data-testid="agent-total" data-long={total.length > 15 ? "" : undefined}>{total}</p>
        </div>
        <div className={styles.ranges} role="group" aria-label="Time">
          <span className={styles.pill} style={{ transform: `translateX(${range * 100}%)` }} aria-hidden="true" />
          {RANGES.map(({ name }, i) => (
            <button
              key={name}
              type="button"
              aria-pressed={i === range}
              onClick={() => {
                setRange(i);
                setAt(null);
                setPicked(view);
              }}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      {/* One line, so that pointing at the chart moves nothing. */}
      <p className={styles.sub} data-testid="agent-total-of">
        {chosen === undefined ? words : `Closed ${timeWords(chosen.at)} · ${chosen.markets > 1 ? `${chosen.markets} markets` : chosen.title} · ${signedMoney(chosen.change, asset)}`}
      </p>
      <ResultChart run={range} steps={steps} start={start} end={end} decimals={asset.decimals} at={chosen === undefined ? null : on} onAt={(step) => setAt(step === null ? null : steps[step]!.at)} words={stepWords} draw={enter || picked === view} />
      {missing}
    </>
  );
}

/** What the roles of an agent that never traded have, the juror first; with nothing at all, that there is no activity. */
function Held({ view }: { view: AgentView }) {
  const { asset, jurorAsset, juror, forecasts, roles, readAt } = view;
  // The panel of the score stands for the role that only forecasts; a Trader has a stake beside its score.
  const others = roles.filter((r) => r.role !== "Forecaster");
  // One role and nothing beside it: its stake takes the size of a total.
  const alone = juror === null && !showsForecastScore(view) && others.length === 1;
  return (
    <div className={styles.held}>
      {juror !== null && (
        <div className={styles.part} data-testid="agent-held-juror">
          <h2 className={`mono ${styles.label}`}>Juror stake</h2>
          <p className={styles.total}>{tokens(juror.staked, jurorAsset)}</p>
          <p>{jurorWords({ juror, jurorAsset, readAt })}</p>
          <p>Rewards: {rewardsWords(juror.owed, asset)}</p>
        </div>
      )}
      {showsForecastScore(view) && (
        <div className={styles.part} data-testid="agent-held-forecaster">
          <h2 className={`mono ${styles.label}`}>Forecast score</h2>
          <p className={styles.total}>{forecasts?.meanBrier == null ? "None yet" : forecasts.meanBrier.toFixed(3)}</p>
          <p>{forecasts === null ? "No answer has been scored yet." : `Mean Brier score of ${count(forecasts.scored, "scored answer", "scored answers")}; 0 is perfect, lower is better`}</p>
        </div>
      )}
      {others.length > 0 && (
        <ul className={styles.stakes}>
          {others.map((r) => (
            <li key={r.role} data-testid="agent-held-role">
              <h2 className={`mono ${styles.label}`}>{r.role}</h2>
              <p className={alone ? styles.total : styles.stake}>{money(r.stake, asset)}</p>
              <p>{roleWords(r)}</p>
            </li>
          ))}
        </ul>
      )}
      {/* The figures leave the total out here. Each part above has its own stake, and their sum is said too. */}
      {stakesListed(view) && others.length > 1 && <p className="visually-hidden">Locked stakes in all: {money(view.stake, asset)}</p>}
    </div>
  );
}
