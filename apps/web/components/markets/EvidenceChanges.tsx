import { formatUtc } from "../../content/sample-markets";
import type { WindowView } from "../../content/market-view";
import styles from "./EvidenceChanges.module.css";

type Props = {
  windows: readonly WindowView[];
  /** True when the values are sample data. */
  sample?: boolean;
};

function sourceParts(url: string): { host: string; path: string } {
  const u = new URL(url);
  return { host: u.host, path: u.pathname === "/" ? "" : u.pathname };
}

const pct = (v: number) => `${v.toFixed(1)}%`;

// Reads only the changes that forecasters reported (status CHANGED). A first check is counted apart and
// never shown as a change. The static site cannot check a snapshot, so a hash is shown as text and nothing
// here links to one, and a source address is shown as host and path text, never as a link (a live address
// is what a forecaster reported). A field a change does not have (a change read from the API has no
// summary, moves or snapshot) gets no line; only a null snapshot says that none was archived.
export function EvidenceChanges({ windows, sample = false }: Props) {
  const changes = windows
    .flatMap((w) => w.changes.map((c) => ({ ...c, window: w.date, windowKey: w.key })))
    .sort((a, b) => (a.observedAt < b.observedAt ? 1 : a.observedAt > b.observedAt ? -1 : a.source < b.source ? -1 : 1));
  const firstChecked = windows.filter((w) => w.firstChecked > 0);
  const omitted = windows.filter((w) => (w.changesOmitted ?? 0) > 0);
  // The sentence is about snapshots: it shows on a sample page and wherever a change carries a snapshot
  // field, and never on a list that has none (a market read from the API).
  const showsSnapshot = sample || changes.some((c) => c.snapshot !== undefined);
  return (
    <>
      <p className={styles.lede}>
        The latest changes in the sources that forecasters watch, newest first.{sample ? " Sample data." : ""}
      </p>
      {showsSnapshot && <p className={styles.reported}>Reported by the forecasters; an archived snapshot can be checked against its hash.</p>}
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
                  Window {c.window} · changed between {formatUtc(c.since)} and {formatUtc(c.observedAt)} (reported)
                  {c.witnesses !== undefined && ` · seen in ${c.witnesses} ${c.witnesses === 1 ? "answer" : "answers"} (reported)`}
                </span>
                {c.summary !== undefined && <span className={styles.summary}>{c.summary}</span>}
                {c.moves !== undefined && (
                  <span className={styles.moves}>
                    {c.moves.map((mv) => (
                      <span key={mv.agent}>{mv.agent}: {pct(mv.from)} to {pct(mv.to)}</span>
                    ))}
                  </span>
                )}
                {c.snapshot !== undefined && (
                  <span className={styles.hash}>
                    {c.snapshot === null ? "Snapshot not available" : `Snapshot hash ${c.snapshot}${sample ? " (sample)" : ""}`}
                  </span>
                )}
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
