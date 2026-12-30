"use client";

import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { AgentView } from "../../content/agent-view.ts";
import { shortHex } from "../markets/TransactionLink";
import { AgentMark } from "./AgentMark";
import type { Figure, TabId } from "./figures.ts";
import { Said } from "./Row";
import styles from "./AgentCard.module.css";

/** How long "Copied", or that the copy was refused, stays. */
const SAID_MS = 6000;

/** Copies the full address, which the page does not print. */
function CopyAddress({ address }: { address: string }) {
  const [said, setSaid] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const say = (words: string) => {
    clearTimeout(timer.current);
    setSaid(words);
    timer.current = setTimeout(() => setSaid(""), SAID_MS);
  };
  // A browser can refuse, or have no clipboard at all for a page that is not secure: both are said, neither is an error.
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      say("Copied");
    } catch {
      say("The browser did not copy it");
    }
  };
  return (
    <>
      <button className={styles.copy} type="button" aria-label="Copy address" onClick={copy}>
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <rect x="6" y="6" width="10" height="10" />
          <path d="M12 6V2H2v10h4" />
        </svg>
      </button>
      {/* There from the start, so that what comes into it is announced. */}
      <span className={`mono ${styles.said}`} role="status" data-testid="agent-copied">{said}</span>
    </>
  );
}

type Props = {
  view: AgentView;
  figures: Figure[];
  /** The figures that the last Refresh changed, and the number of the answer they came with. */
  changed: ReadonlySet<string>;
  round: number;
  onOpen: (tab: TabId) => void;
  enter: boolean;
};

export function AgentCard({ view, figures, changed, round, onOpen, enter }: Props) {
  const roles = [...view.roles.map((r) => r.role), ...(view.juror === null ? [] : ["Juror"])];
  return (
    <section className={styles.card} aria-labelledby="agent-who" data-testid="agent-card" data-enter={enter ? "" : undefined}>
      <div className={styles.who}>
        <AgentMark address={view.address} enter={enter} />
        <div className={styles.identity}>
          <div className={styles.address}>
            <h2 id="agent-who" className={styles.short}>{shortHex(view.address)}</h2>
            <CopyAddress address={view.address} />
          </div>
          {roles.length > 0 && (
            <ul className={styles.roles} aria-label="Roles" data-testid="agent-chips">
              {roles.map((role) => (
                <li key={role} className={styles.chip}>{role}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className={styles.figures} data-testid="agent-facts" data-count={figures.length}>
        {figures.map(({ test, label, value, unit, to, notes }) => {
          const marked = changed.has(test);
          const figure = (
            <>
              <span className={`mono ${styles.label}`}>{label}</span>{" "}
              <span key={marked ? round : "kept"} className={marked ? `${styles.value} ${styles.changed}` : styles.value} data-changed={marked ? "" : undefined}>
                {value}
                {unit !== undefined && <span className={styles.unit}> {unit}</span>}
              </span>
            </>
          );
          return (
            <div key={test} className={styles.figure} data-testid={`agent-fact-${test}`}>
              {to === undefined ? (
                figure
              ) : (
                // The tab is open before components/HashLinks.tsx goes to it, which keeps the address in the URL.
                <a className={styles.jump} href={`#${to}`} data-smooth="" onClick={() => flushSync(() => onOpen(to))}>{figure}</a>
              )}
              {notes.map((note) => (
                <span key={typeof note === "string" ? note : note.said} className={styles.note}>{typeof note === "string" ? note : <Said {...note} />}</span>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}
