"use client";

import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { timeWords, type AgentView } from "../../content/agent-view.ts";
import { land } from "../../lib/landing.ts";
import { failureMessage, type Failure } from "../markets/read-failure.ts";
import { AgentCard } from "./AgentCard";
import { Attention } from "./Attention";
import { figuresOf, hasTraded, TABS, type TabId } from "./figures.ts";
import { Records } from "./Records";
import { hasRolePanels, ResultCard } from "./ResultCard";
import { shelvesOf } from "./shelves";
import styles from "./AgentDashboard.module.css";

// An agent that was read: its two cards, what needs attention and its lists. AgentDashboard.tsx loads this with import().

/** The tab that the URL names, or null. */
const namedTab = (): TabId | null => TABS.find((tab) => window.location.hash === `#${tab}`) ?? null;

export function Ready({ view, failed, again, busy, refreshed, arrives }: { view: AgentView; failed: Failure | undefined; again: () => void; busy: boolean; refreshed: boolean; arrives: boolean }) {
  // Only the first answer comes in: parts of a later one are in place or added without motion.
  const [first] = useState(view);
  const enter = arrives && view === first;
  // What was shown before this answer, when a Refresh brought it.
  const [seen, setSeen] = useState<{ view: AgentView; before: AgentView | null; round: number }>({ view, before: null, round: 0 });
  // The rows of a list come in for an agent or a tab just opened, and not for a Refresh, a Back or a search.
  const [rowsEnter, setRowsEnter] = useState(enter);
  if (seen.view !== view) {
    setSeen({ view, before: refreshed ? seen.view : null, round: seen.round + 1 });
    setRowsEnter(false);
  }

  const [tab, setTab] = useState<TabId | null>(namedTab);
  useLayoutEffect(() => {
    // Again once mounted: on the way to another agent the URL may not have been written yet.
    setTab(namedTab());
    const named = () => {
      setTab(namedTab());
      setRowsEnter(false);
    };
    window.addEventListener("popstate", named);
    window.addEventListener("hashchange", named);
    return () => {
      window.removeEventListener("popstate", named);
      window.removeEventListener("hashchange", named);
    };
  }, []);
  // A link to one of the tabs finds it only now (lib/landing.ts). A frame later, when what arrives with the agent above
  // it (the button in OpenedAgents) is in place.
  useEffect(() => {
    const frame = requestAnimationFrame(() => land(TABS));
    return () => cancelAnimationFrame(frame);
  }, []);

  const shelves = useMemo(() => shelvesOf(view), [view]);
  const present = shelves.map((s) => s.id);
  const open = tab !== null && present.includes(tab) ? tab : present[0];
  const show = (next: TabId) => {
    if (next !== open) setRowsEnter(true);
    setTab(next);
  };
  const choose = (next: TabId) => {
    show(next);
    // In place of the entry there is: tabs are not steps that Back goes through. Null, so that the router takes it in.
    window.history.replaceState(null, "", `#${next}`);
  };

  const figures = figuresOf(view, present);
  const earlier = seen.before === null ? null : new Map(figuresOf(seen.before, present).map((f) => [f.test, `${f.value} ${f.unit ?? ""}`]));
  const changed = new Set(figures.filter((f) => earlier?.has(f.test) && earlier.get(f.test) !== `${f.value} ${f.unit ?? ""}`).map((f) => f.test));
  const right = hasTraded(view) || hasRolePanels(view);

  return (
    <>
      {failed !== undefined && <p className={styles.lede} role="status" data-testid="agent-not-refreshed">{failureMessage(failed)} This is what was read before.</p>}
      {view.stale && <p className={styles.lede} role="status" data-testid="agent-stale">The API is behind the chain right now, so the latest activity may be missing.</p>}
      {view.incomplete && <p className={styles.lede} data-testid="agent-incomplete">There is more than this page reads: the newest markets or the oldest trades can be missing, and the lists and totals are not complete.</p>}

      <div className={styles.cards} data-single={right ? undefined : ""} data-held={hasTraded(view) ? undefined : ""}>
        <AgentCard view={view} figures={figures} changed={changed} round={seen.round} onOpen={show} enter={enter} />
        {right && <ResultCard view={view} enter={enter} />}
      </div>

      <Attention view={view} enter={enter} />

      <Records
        shelves={shelves}
        open={open}
        onOpen={choose}
        enter={rowsEnter}
        onStill={() => setRowsEnter(false)}
        told={right}
        source={
          <div className={styles.source}>
            <p className={`mono ${styles.updated}`} data-testid="agent-source">Updated {timeWords(view.readAt)}</p>
            <button className={`${styles.button} ${styles.refresh}`} type="button" onClick={again} disabled={busy} data-busy={busy ? "" : undefined}>{busy ? "Reading" : "Refresh"}</button>
          </div>
        }
      />
    </>
  );
}
