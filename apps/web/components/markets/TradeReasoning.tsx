import { fillPrice, groupTradeReasoning, type TradeReasoning as Reasoning, type TradeThesis, type TradeSide } from "../../lib/api/to-view.ts";
import { failureMessage, type Failure } from "./read-failure.ts";
import styles from "./ForecastReasoning.module.css";

// What the agents of one window published about their trades, under their answers. Untrusted, like the
// reasoning: text is drawn as React text only. The one link is a fill's transaction, built from a constant
// host and a hash the reader has checked. ForecastReasoning does the reading.

/** The trade reasoning behind one answer. */
export type TradeRead =
  | { state: "none" }
  | { state: "shown"; reasoning: Reasoning }
  /** In the document the note's `detail` names, which is being read. */
  | { state: "reading"; hash: string }
  | ({ state: "failed"; hash: string } & Failure);

const TRANSACTION_URL = "https://sepolia.basescan.org/tx/";

/** An address or a hash, shortened to its two ends. */
export const shortHex = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;

function label({ role, quote }: TradeThesis, takerSide: TradeSide | null): string {
  if (role === "maker") return quote === 1 ? "Maker" : `Maker, quote ${quote}`;
  const taker = takerSide === null ? "Taker" : `Taker, bought ${takerSide}`;
  return quote === 1 ? taker : `${taker}, part ${quote}`;
}

function Addresses({ of }: { of: readonly string[] }) {
  return of.map((address, i) => (
    <span key={address} title={address}>
      {i > 0 && ", "}
      {shortHex(address)}
    </span>
  ));
}

function Group({ forecasters, reasoning }: { forecasters: string[]; reasoning: Reasoning }) {
  const publishers = forecasters.map(shortHex).join(", ");
  return (
    <div className={styles.thesisGroup} data-testid="thesis-group">
      <p className={styles.meta}>
        Published by <Addresses of={forecasters} />
      </p>
      {reasoning.theses.map((thesis) => {
        const role = label(thesis, reasoning.takerSide);
        return (
          <div key={`${thesis.role}${thesis.quote}`}>
            <p className={styles.role} data-testid="thesis-role">{role}</p>
            <p className={styles.text} dir="auto" data-testid="thesis-text" tabIndex={0} role="group" aria-label={`Trade reasoning: ${role}, published by ${publishers}`}>
              {thesis.text}
            </p>
          </div>
        );
      })}
      {reasoning.fills.length > 0 && (
        <ul className={styles.fills} aria-label="Fills">
          {reasoning.fills.map((fill, i) => (
            <li key={i}>
              {fill.side} at {fillPrice(fill.priceBps)}
              {fill.tx !== null && (
                <>
                  {" "}
                  <a href={`${TRANSACTION_URL}${fill.tx}`} rel="noreferrer" title={`Transaction ${fill.tx}`}>
                    {shortHex(fill.tx)}
                  </a>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Nothing at all when no answer has trade reasoning to show and none failed to load. */
export function TradeReasoning({ answers }: { answers: readonly { forecaster: string; tradeRead: TradeRead }[] }) {
  const groups = groupTradeReasoning(
    answers.flatMap(({ forecaster, tradeRead }) => (tradeRead.state === "shown" ? [{ forecaster, reasoning: tradeRead.reasoning }] : [])),
  );
  // One line for each document that did not load, naming the agents whose notes point at it.
  const failed = new Map<string, { failure: Failure; forecasters: string[] }>();
  for (const { forecaster, tradeRead } of answers) {
    if (tradeRead.state !== "failed") continue;
    const entry = failed.get(tradeRead.hash) ?? { failure: tradeRead, forecasters: [] };
    if (!entry.forecasters.includes(forecaster)) entry.forecasters.push(forecaster);
    failed.set(tradeRead.hash, entry);
  }
  if (groups.length === 0 && failed.size === 0) return null;
  return (
    <div className={styles.published} data-testid="trade-reasoning">
      <h4 className={styles.h4}>Trade reasoning</h4>
      {groups.length > 0 && <p className={styles.state}>The agents&apos; own words. Blink checks neither them nor the fills.</p>}
      {groups.map((group) => (
        <Group key={group.key} forecasters={group.forecasters} reasoning={group.reasoning} />
      ))}
      {[...failed].map(([hash, { failure, forecasters }]) => (
        <p key={hash} className={styles.state}>
          The trade reasoning from <Addresses of={forecasters} /> did not load. {failureMessage(failure)}
        </p>
      ))}
    </div>
  );
}
