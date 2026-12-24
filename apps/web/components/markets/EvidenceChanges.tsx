import { formatUtc, type WindowView } from "../../content/market-view";
import styles from "./EvidenceChanges.module.css";

type Props = { windows: readonly WindowView[] };

function sourceParts(url: string): { host: string; path: string } {
  const u = new URL(url);
  return { host: u.host, path: u.pathname === "/" ? "" : u.pathname };
}

// Reads only the changes that forecasters reported (status CHANGED). A first check is counted apart and
// never shown as a change. A source address is what a forecaster reported, so it is shown as host and path
// text, never as a link.
export function EvidenceChanges({ windows }: Props) {
  const changes = windows
    .flatMap((w) => w.changes.map((c) => ({ ...c, window: w.date, windowKey: w.key })))
    .sort((a, b) => (a.observedAt < b.observedAt ? 1 : a.observedAt > b.observedAt ? -1 : a.source < b.source ? -1 : 1));
  const firstChecked = windows.filter((w) => w.firstChecked > 0);
  const omitted = windows.filter((w) => w.changesOmitted > 0);
  return (
    <>
      <p className={styles.lede}>
        The latest changes in the sources that forecasters watch, newest first.
      </p>
      {changes.length === 0 ? (
        <p className={styles.none}>No source change was reported in these windows.</p>
      ) : (
        <ol className={styles.list} data-testid="changes">
          {changes.map((c) => {
            const { host, path } = sourceParts(c.source);
            return (
              <li key={`${c.windowKey}-${c.source}`} className={styles.item} data-testid="change" data-observed={c.observedAt}>
                <b>{host}</b>
                <span className={styles.path}>{path}</span>
                <span className={styles.meta}>
                  Window {c.window} · changed between {formatUtc(c.since)} and {formatUtc(c.observedAt)} (reported) · seen in {c.witnesses}{" "}
                  {c.witnesses === 1 ? "answer" : "answers"} (reported)
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {omitted.length > 0 && (
        <ul className={styles.omitted}>
          {omitted.map((w) => (
            <li key={w.key} data-testid="changes-omitted">
              Window {w.date}: {w.changesOmitted} more changed {w.changesOmitted === 1 ? "source" : "sources"} (reported)
            </li>
          ))}
        </ul>
      )}
      {firstChecked.length > 0 && (
        <p className={styles.first}>
          First checked, not a change:{" "}
          {firstChecked.map((w) => `${w.firstChecked} ${w.firstChecked === 1 ? "source" : "sources"} on ${w.date}`).join("; ")}.
        </p>
      )}
    </>
  );
}
