"use client";

import { useSyncExternalStore } from "react";
import { Link } from "../Link";
import { shortHex } from "../markets/TransactionLink";
import { forgetAgents, openedAgents, storedAgents, watchAgents } from "./opened-agents.ts";
import styles from "./AgentDashboard.module.css";

/** The agents opened before, without the one on screen. The server's HTML has none. */
export function OpenedAgents({ shown }: { shown: string | null }) {
  const stored = useSyncExternalStore(watchAgents, storedAgents, () => null);
  const others = openedAgents(stored).filter((address) => address !== shown).slice(0, 5);
  if (others.length === 0) return null;
  const forget = () => {
    forgetAgents();
    // The button goes with the list: the focus would be lost.
    document.getElementById("agent-address")?.focus();
  };
  return (
    <nav className={styles.opened} aria-labelledby="opened-h">
      <p id="opened-h" className={`mono ${styles.label}`}>Agents opened before</p>
      <ul className={styles.agents}>
        {others.map((address) => (
          <li key={address}>
            <Link href={`/dashboard/?address=${address}`} title={address}>{shortHex(address)}</Link>
          </li>
        ))}
      </ul>
      <p className={styles.kept}>
        Kept in this browser only. <button type="button" className={styles.forget} onClick={forget}>Forget them</button>
      </p>
    </nav>
  );
}
