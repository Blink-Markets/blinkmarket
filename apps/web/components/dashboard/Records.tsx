"use client";

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { TABS, type TabId } from "./figures.ts";
import { ListTools } from "./ListTools";
import type { Shelf } from "./shelves";
import styles from "./Records.module.css";

/** The rows shown before the rest is asked for. */
const SHOWN = 6;

type Props = {
  shelves: Shelf[];
  /** The tab that is open, one of `shelves`; undefined when none has rows. */
  open: TabId | undefined;
  onOpen: (tab: TabId) => void;
  /** Said at the end of the tabs' line: when the page read, and Refresh. */
  source: ReactNode;
  /** There is something to show beside the figures, so no line says that there is no activity. */
  told: boolean;
  /** The rows come in one after the other: for an agent or a tab just opened. */
  enter: boolean;
  onStill: () => void;
};

/** The tabs of the dashboard (the ARIA tabs pattern) and the list of the open one. The hash of the URL names it. */
export function Records({ shelves, open, onOpen, source, told, enter, onStill }: Props) {
  const list = useRef<HTMLDivElement>(null);
  const [bar, setBar] = useState<{ left: number; width: number } | null>(null);
  // What was typed, chosen and unfolded is for one tab: it stays through a Refresh, and another tab starts anew.
  const fresh = { tab: open, search: "", sort: 0, all: false, used: false };
  const [tools, setTools] = useState(fresh);
  if (tools.tab !== open) setTools(fresh);
  const { search, sort, all, used } = tools.tab === open ? tools : fresh;
  const change = (next: Partial<typeof tools>) => {
    onStill();
    setTools((now) => ({ ...now, ...next }));
  };

  // The line under the open tab is placed from what the browser drew, also when the font arrives or the width changes.
  useLayoutEffect(() => {
    const tabs = list.current;
    const tab = tabs?.querySelector<HTMLElement>("[aria-selected=true]");
    if (tabs == null || tab == null) return;
    const place = () => setBar({ left: tab.offsetLeft, width: tab.offsetWidth });
    place();
    // A tab outside the strip is brought into it, without moving the page.
    if (tab.offsetLeft < tabs.scrollLeft || tab.offsetLeft + tab.offsetWidth > tabs.scrollLeft + tabs.clientWidth) tabs.scrollLeft = tab.offsetLeft;
    const observer = new ResizeObserver(place);
    for (const each of tabs.querySelectorAll("[role=tab]")) observer.observe(each);
    observer.observe(tabs);
    return () => observer.disconnect();
  }, [open, shelves.length]);

  // Rows that "Show all" brought take the focus: the button that had it is gone.
  const [more, setMore] = useState(false);
  useEffect(() => {
    if (!more) return;
    setMore(false);
    document.querySelector<HTMLElement>(`#${open} li:nth-child(${SHOWN + 1}) a`)?.focus({ preventScroll: true });
  }, [more, open]);

  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = shelves.findIndex((s) => s.id === open);
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: shelves.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = shelves[(to + shelves.length) % shelves.length]!;
    onOpen(next.id);
    document.getElementById(`tab-${next.id}`)?.focus();
  };

  return (
    <div className={styles.records}>
      {/* Where there is no room beside the tabs, the line goes above them (wrap-reverse), so that the list follows the
          tabs at once, also where a link to a tab lands. */}
      <div className={styles.head}>
        {shelves.length === 0 ? (
          !told && <p className={styles.empty} data-testid="agent-empty">No activity yet.</p>
        ) : (
          <div className={styles.tabs} role="tablist" aria-label="Activity" ref={list} onKeyDown={keys}>
            {shelves.map((s) => (
              <button key={s.id} id={`tab-${s.id}`} className={styles.tab} type="button" role="tab" aria-selected={s.id === open} aria-controls={s.id} tabIndex={s.id === open ? 0 : -1} onClick={() => onOpen(s.id)}>
                {s.label} <sup>{s.count}</sup>
              </button>
            ))}
            {bar !== null && <span className={styles.underline} style={{ width: bar.width, transform: `translateX(${bar.left}px)` }} aria-hidden="true" />}
          </div>
        )}
        {source}
      </div>
      {TABS.map((id) => {
        const s = shelves.find((each) => each.id === id);
        if (s === undefined) return null;
        const rows = id === open ? s.rows(search, sort) : [];
        // A search shows all it finds.
        const whole = all || search !== "";
        return (
          <section key={id} id={id} className={styles.panel} role="tabpanel" aria-labelledby={`tab-${id}`} tabIndex={-1} hidden={id !== open} data-testid={s.testid}>
            {id === open && (
              <>
                {/* Only a list longer than what is shown at once; once used, they stay, however long a Refresh leaves it. */}
                {(used || s.count > SHOWN) && <ListTools what={s.what} search={search} onSearch={(text) => change({ search: text, used: true })} sort={sort} sorts={s.sorts} onSort={(place) => change({ sort: place, used: true })} />}
                <ul className={styles.list} data-enter={enter ? "" : undefined}>{whole ? rows : rows.slice(0, SHOWN)}</ul>
                <p className={styles.none} role="status">{rows.length === 0 ? (s.what === "roles" ? "No role matches." : "No market matches.") : ""}</p>
                {!whole && rows.length > SHOWN && (
                  <button
                    className={styles.more}
                    type="button"
                    onClick={() => {
                      change({ all: true });
                      setMore(true);
                    }}
                  >
                    Show all {rows.length}
                  </button>
                )}
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}
