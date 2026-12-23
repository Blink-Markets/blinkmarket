"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import Link from "next/link";
import type { LiveRowRead, LiveRowView } from "../../content/market-view";
import { failureMessage, type Failure } from "./read-failure.ts";
import styles from "./LiveMarkets.module.css";

// The testnet markets read from the public API in the visitor's browser: all of them on /markets, the
// newest few on the home page. The page gives the heading.
// The reader and the mapper bring zod and the schemas (about 100 KB gzipped), so they are loaded with
// import() once the list is near the screen: the rest of the page renders without that chunk, and a
// visitor who never gets this far never downloads it and makes no request. Only a title from a market's
// spec is shown, as text; the one link is the internal live market page, built from a validated id.
// The head row is hidden from assistive technology and below 1024 px, so each value of a row carries
// its own visually hidden label.

const MAX_ROWS = 100;
/** How far below the screen the list starts to load. */
const NEAR = "400px";

type Done = { rows: LiveRowView[]; hasMore: boolean; freshnessFailure: Failure | null };
type Loaded = ({ phase: "error" } & Failure) | ({ phase: "ready" } & Done);

async function load(newest: number | undefined): Promise<Loaded> {
  let reader: typeof import("../../lib/api/reader.ts");
  let view: typeof import("../../lib/api/to-view.ts");
  try {
    [reader, view] = await Promise.all([import("../../lib/api/reader.ts"), import("../../lib/api/to-view.ts")]);
  } catch {
    // The chunk itself could not be fetched: for the visitor that is the same as an API that cannot be reached.
    return { phase: "error", kind: "UNREACHABLE" };
  }
  const failure = (reason: unknown): Failure =>
    reason instanceof reader.ReaderError ? { kind: reason.kind, retryAfterSeconds: reason.retryAfterSeconds } : { kind: "UNREACHABLE" };

  let page: Awaited<ReturnType<typeof reader.listMarkets>>;
  try {
    page = await reader.listMarkets({ limit: MAX_ROWS });
  } catch (reason) {
    return { phase: "error", ...failure(reason) };
  }
  const rows = view.toLiveRows(page.items).slice(0, newest);
  const hasMore = page.next !== null;
  const ids = view.idsToRead(rows);
  if (ids.length === 0) return { phase: "ready", rows, hasMore, freshnessFailure: null };
  try {
    // One request for every open market among the newest 20 rows shown; no other freshness request is made.
    const batch = await reader.getFreshnessBatch(ids, { windows: 4 });
    return { phase: "ready", rows: view.withFreshness(rows, batch.items), hasMore, freshnessFailure: null };
  } catch (reason) {
    return { phase: "ready", rows, hasMore, freshnessFailure: failure(reason) };
  }
}

const levelNames: Record<LiveRowRead["level"], string> = {
  CURRENT: "Current",
  AGING: "Aging",
  STALE: "Stale",
  NONE: "No answers",
};

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const pct = (v: number) => `${v.toFixed(1)}%`;

type Props = {
  /** Show only this many of the newest markets; without it, every market read. */
  newest?: number;
};

export function LiveMarkets({ newest }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // A result belongs to the attempt it was requested for; one for another attempt is stale.
  const [result, setResult] = useState<{ attempt: number; loaded: Loaded } | null>(null);

  useEffect(() => {
    if (root.current === null) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      setNear(true);
      observer.disconnect();
    }, { rootMargin: NEAR });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!near) return;
    // The reader takes no signal: a response that arrives after the visitor left the page, or after
    // another attempt began, is dropped here.
    let active = true;
    void load(newest).then((loaded) => {
      if (active) setResult({ attempt, loaded });
    });
    return () => {
      active = false;
    };
  }, [near, newest, attempt]);

  const loaded = result !== null && result.attempt === attempt ? result.loaded : null;
  const retry = () => setAttempt((n) => n + 1);

  return (
    <div ref={root}>
      <p className={`mono ${styles.notice}`}>Read from the public API · Base Sepolia testnet · Test assets have no value</p>
      {loaded === null ? (
        <>
          <p className={styles.lede} role="status">Reading the testnet markets from the public API.</p>
          <noscript><p className={styles.lede}>This list needs JavaScript.</p></noscript>
        </>
      ) : loaded.phase === "error" ? (
        <div className={styles.error} data-testid="live-markets-error" data-kind={loaded.kind}>
          <p>{failureMessage(loaded)}</p>
          <button className={styles.button} type="button" data-testid="live-markets-retry" onClick={retry}>Try again</button>
        </div>
      ) : (
        <Ready done={loaded} newest={newest} retry={retry} />
      )}
    </div>
  );
}

function Ready({ done, newest, retry }: { done: Done; newest: number | undefined; retry: () => void }) {
  const { rows, hasMore, freshnessFailure } = done;
  if (rows.length === 0) return <p className={styles.lede} data-testid="live-markets-empty">No testnet markets yet.</p>;
  return (
    <>
      <p className={styles.lede}>
        {newest === undefined
          ? "Newest first. Forecast and freshness are read for the open markets among the 20 newest; what forecasters reported in their notes is marked (reported)."
          : "The newest markets. Forecast and freshness are read for the open ones; what forecasters reported in their notes is marked (reported)."}
      </p>
      {hasMore && (
        <p className={styles.lede} data-testid="live-markets-more">
          {newest === undefined
            ? `Showing the first ${MAX_ROWS} testnet markets, newest of these first.`
            : `These are the newest of the first ${MAX_ROWS} testnet markets.`}
        </p>
      )}
      {freshnessFailure !== null && (
        <div className={styles.error} data-testid="live-markets-freshness-error" data-kind={freshnessFailure.kind}>
          <p>This page could not read the forecast freshness. {failureMessage(freshnessFailure)}</p>
          <button className={styles.button} type="button" data-testid="live-markets-retry" onClick={retry}>Try again</button>
        </div>
      )}
      <div className={styles.ledger}>
        <div className={`${styles.row} ${styles.head} mono`} aria-hidden="true">
          <span>Question</span><span>Mode</span><span>Consensus · YES</span><span>State</span><span>Freshness</span>
        </div>
        <ol className={styles.list}>
          {rows.map((row) => (
            <Row key={row.id} row={row} />
          ))}
        </ol>
      </div>
    </>
  );
}

function NotShown() {
  return (
    <>
      <span aria-hidden="true">–</span>
      <span className="visually-hidden">Not shown</span>
    </>
  );
}

function Row({ row }: { row: LiveRowView }) {
  const read = row.read;
  return (
    <li className={styles.row} data-testid="live-market-row">
      <p className={styles.question}>
        {row.href === null ? row.title : <Link className={styles.link} href={row.href}>{row.title}</Link>}
      </p>
      <span className={styles.mode} data-testid="live-row-mode">
        <span className="visually-hidden">Mode: </span>
        <span className="tag">{row.mode}</span>
      </span>
      <span className={styles.consensus} data-testid="live-row-consensus">
        <span className="visually-hidden">Consensus, YES: </span>
        {read === null ? (
          <NotShown />
        ) : read.consensus === null ? (
          <span>No answers yet</span>
        ) : (
          <>
            <span className={styles.track} aria-hidden="true">
              <span className={styles.fill} style={{ width: pct(read.consensus) }} />
              <span className={styles.marker} style={{ "--p": read.consensus / 100 } as CSSProperties} />
            </span>
            <span className={styles.pct}>{pct(read.consensus)}</span>
          </>
        )}
      </span>
      <span className={`mono ${styles.state}`} data-testid="live-row-state">
        <span className="visually-hidden">State: </span>
        {row.state}
      </span>
      <span className={styles.freshness} data-testid="live-row-freshness" data-read={read === null ? "false" : "true"}>
        <span className="visually-hidden">Freshness: </span>
        {read === null ? (
          <NotShown />
        ) : read.level === "NONE" ? (
          <span>No answers in the latest windows</span>
        ) : (
          <>
            <span className={styles.level} data-level={read.level}>{levelNames[read.level]}</span>
            <span className={styles.sub}>{count(read.windowsBehind, "window", "windows")} behind</span>
            <span className={styles.sub}>
              {read.analysed} of {count(read.answers, "answer", "answers")} analysed (reported)
            </span>
          </>
        )}
      </span>
    </li>
  );
}
