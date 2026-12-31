import type { CSSProperties, ReactNode } from "react";
import { dayWords, isWritable, timeWords } from "../../content/agent-view.ts";
import { Link } from "../Link";
import styles from "./Records.module.css";

// The parts a row of the dashboard's tabs is made of. The title is the row's link, and the whole row is its target
// (Records.module.css), but for what has a link of its own.

type Props = {
  testid: string;
  status?: string;
  /** The place in the list, which sets when the row comes in. */
  place: number;
  title: string;
  /** Null where there is no market page to open. */
  href: string | null;
  meta: ReactNode;
  middle?: ReactNode;
  figure?: ReactNode;
  note?: ReactNode;
};

export function Row({ testid, status, place, title, href, meta, middle, figure, note }: Props) {
  return (
    <li className={styles.row} data-testid={testid} data-status={status} style={{ "--i": Math.min(place, 8) } as CSSProperties}>
      <div className={styles.about}>
        <h3 className={styles.name}>{href === null ? title : <Link href={href}>{title}</Link>}</h3>
        <div className={styles.meta}>{meta}</div>
      </div>
      {/* A row without a number on the right takes that room for its bar. */}
      <div className={styles.middle} data-wide={figure === undefined ? "" : undefined}>{middle}</div>
      {figure !== undefined && (
        // On a narrow screen more than a word about the number is given more room under it (Records.module.css).
        <div className={styles.figure} data-long={typeof note === "string" && note.length < 6 ? undefined : ""}>
          <b>{figure}</b>
          <span className={styles.note}>{note}</span>
        </div>
      )}
      {href !== null && <span className={styles.arrow} aria-hidden="true">→</span>}
    </li>
  );
}

/** Words for the eye that leave out a unit, digits or part of a sentence, with all of them for assistive technology. */
export function Said({ seen, said }: { seen: string; said: string }) {
  return (
    <span>
      <span aria-hidden="true">{seen}</span>
      <span className="visually-hidden">{said}</span>
    </span>
  );
}

/** The first row that "Show all" brought takes the focus, as the button that had it is gone: on its link, or itself. */
export function focusRow(row: Element | null | undefined) {
  if (row != null) (row.querySelector("a") ?? Object.assign(row as HTMLElement, { tabIndex: -1 })).focus({ preventScroll: true });
}

/** A side of a market and the number of shares of it. */
export function Side({ side, shares }: { side: "YES" | "NO"; shares: string }) {
  return <span className={side === "YES" ? `${styles.side} ${styles.yes}` : `${styles.side} ${styles.no}`}>{shares} {side}</span>;
}

/** A close or a trade: short words, and the time in full for the pointer, the keyboard and assistive technology. */
export function When({ at, words, verb }: { at: number; words?: string; verb?: "closes" | "closed" }) {
  if (!isWritable(at)) return <span>{verb === undefined ? "time" : "close time"} not available</span>;
  return (
    <span className={styles.when}>
      <time dateTime={new Date(at * 1000).toISOString()}>{words ?? (verb === undefined ? dayWords(at) : `${verb} ${dayWords(at)}`)}</time>{" "}
      <span className={styles.full}>{verb === undefined ? "" : `${verb} `}{timeWords(at)}</span>
    </span>
  );
}

/** How much of the most there could be is taken. The words above the bar say the amounts. */
export function Bar({ part, whole }: { part: bigint; whole: bigint }) {
  if (whole <= 0n) return null;
  const percent = Number(((part > whole ? whole : part) * 10_000n) / whole) / 100;
  return (
    <span className={styles.track} aria-hidden="true">
      {/* Nothing taken is an empty bar: the fill has a least width, to be seen at all. */}
      {part > 0n && <span className={styles.fill} style={{ width: `${percent}%` }} data-testid="agent-bar" />}
    </span>
  );
}

/** A gain to the right of zero or a loss to the left, on the scale of the list: `most` is its largest result either way. */
export function Balance({ result, most }: { result: bigint; most: bigint }) {
  const size = result < 0n ? -result : result;
  const percent = most === 0n ? 0 : Number((size * 5_000n) / most) / 100;
  return (
    <span className={styles.balance} aria-hidden="true">
      {result !== 0n && <span className={result < 0n ? styles.loss : styles.gain} style={{ width: `${percent}%` }} data-testid="agent-balance" data-sign={result < 0n ? "loss" : "gain"} />}
    </span>
  );
}
