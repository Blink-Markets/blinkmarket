"use client";

import { useEffect, useRef, useState } from "react";
import { attentionWords, type AgentView } from "../../content/agent-view.ts";
import { Link } from "../Link";
import { focusRow } from "./Row";
import styles from "./Records.module.css";

/** The lines shown before the rest is asked for. */
const SHOWN = 8;

/** With nothing listed there is no block: a read may be behind or partial, so the page claims nothing then. */
export function Attention({ view, enter }: { view: AgentView; enter: boolean }) {
  const [all, setAll] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (all) focusRow(list.current?.children[SHOWN]);
  }, [all]);
  const items = view.attention;
  if (items.length === 0) return null;
  return (
    <section className={styles.attention} aria-labelledby="attention-h" data-testid="agent-attention" data-enter={enter ? "" : undefined}>
      <h2 id="attention-h" className={`mono ${styles.attentionTitle}`}>Needs attention</h2>
      <ul className={styles.items} ref={list}>
        {(all ? items : items.slice(0, SHOWN)).map((item) => (
          <li key={`${item.kind}-${"marketId" in item ? item.marketId : "role" in item ? item.role : "juror"}`} className={styles.item}>
            {attentionWords(item, view)}
            {item.kind === "redeem" && <> {item.href === null ? item.title : <Link href={item.href}>{item.title}</Link>}</>}
          </li>
        ))}
      </ul>
      {!all && items.length > SHOWN && (
        <button className={styles.more} type="button" onClick={() => setAll(true)}>Show all {items.length}</button>
      )}
    </section>
  );
}
