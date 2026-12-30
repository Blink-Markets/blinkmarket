import type { ReactNode } from "react";
import styles from "./AgentDashboard.module.css";

/** The sections of the dashboard, by their id: a figure can lead to one, and so can a link to the page. */
export const SECTIONS = ["positions", "roles", "created", "finished", "trades"] as const;
export type SectionId = (typeof SECTIONS)[number];

/**
 * One figure at the top of the dashboard. With a section, the whole of it is a link to that place on the page, which keeps
 * the address in the URL (components/HashLinks.tsx follows it). `changed` marks a value that the last Refresh changed;
 * `round` counts the answers shown, so that a second change is marked anew. The value is always the one that was read.
 */
export function Fact({ label, value, test, to, changed, round, children }: { label: string; value: string; test: string; to?: SectionId | undefined; changed: boolean; round: number; children: ReactNode }) {
  const figure = (
    <>
      <span className={`mono ${styles.label}`}>
        {label}
        {to !== undefined && <span className={styles.arrow} aria-hidden="true">↓</span>}
      </span>
      <span key={changed ? round : "kept"} className={changed ? `${styles.val} ${styles.changed}` : styles.val} data-changed={changed ? "" : undefined}>{value}</span>
    </>
  );
  return (
    <div className={styles.fact} data-testid={`agent-fact-${test}`}>
      {to === undefined ? figure : <a className={styles.jump} href={`#${to}`} data-smooth="">{figure}</a>}
      {children}
    </div>
  );
}
