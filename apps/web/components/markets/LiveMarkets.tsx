"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { useReading, whenIdle } from "../../lib/when-idle.ts";
import { Link } from "../Link";
import { analysisWords, formatUnixUtc, type LiveGroup, type LiveRowRead, type LiveRowView } from "../../content/market-view";
import { failureMessage, failureOf, type Failure } from "./read-failure.ts";
import { RecentReads } from "./recent-reads.ts";
import { Bone, Placeholder } from "./Skeleton";
import styles from "./LiveMarkets.module.css";

// The testnet markets read from the public API in the visitor's browser: all of them on /markets, the
// newest few on the home page. The page gives the heading.
// The reader and the mapper bring zod and the schemas (about 100 KB gzipped), so they are loaded with
// import() once the list is near the screen: the rest of the page renders without that chunk, and a
// visitor who never gets this far never downloads it and makes no request. Only a title from a market's
// spec is shown, as text; the one link is the internal live market page, built from a validated id.
// The last result stays in memory: a visitor who comes back from a market finds the list as it was, and it is
// read again in the background when it is old.
// The head row is hidden from assistive technology and below 1024 px, so each value of a row carries
// its own visually hidden label.

const MAX_ROWS = 100;
/** How far below the screen the list starts to load. */
const NEAR = "400px";

/**
 * `readAt` is when the list was read, in unix seconds: the API's clock, or the visitor's when the API gave none.
 * `incomplete` says that the forecasts of a row, or of all, could not be read.
 */
type Done = { readAt: number; rows: LiveRowView[]; hasMore: boolean; freshnessFailure: Failure | null; incomplete: boolean };
type Loaded = ({ phase: "error" } & Failure) | ({ phase: "ready" } & Done);
type Filter = "all" | LiveGroup;

/** One result for the home page's list and one for the whole list. */
const recent = new RecentReads<Done>(2);
/** The group the visitor last chose on the whole list. */
let lastFilter: Filter = "all";

async function load(newest: number | undefined): Promise<Loaded> {
  let reader: typeof import("../../lib/api/reader.ts");
  let view: typeof import("../../lib/api/to-view.ts");
  try {
    [reader, view] = await Promise.all([import("../../lib/api/reader.ts"), import("../../lib/api/to-view.ts")]);
  } catch {
    // The chunk itself could not be fetched: for the visitor that is the same as an API that cannot be reached.
    return { phase: "error", kind: "UNREACHABLE" };
  }

  const clock = Math.floor(Date.now() / 1000);
  let page: Awaited<ReturnType<typeof reader.listMarkets>>;
  try {
    page = await reader.listMarkets({ limit: MAX_ROWS });
  } catch (reason) {
    return { phase: "error", ...failureOf(reason) };
  }
  const rowsAt = (readAt: number) => view.toLiveRows(page.items, readAt).slice(0, newest);
  const rows = rowsAt(clock);
  const hasMore = page.next !== null;
  const ids = view.idsToRead(rows);
  if (ids.length === 0) return { phase: "ready", readAt: clock, rows, hasMore, freshnessFailure: null, incomplete: false };
  try {
    // One request for the newest 20 rows shown; no other freshness request is made.
    const batch = await reader.getFreshnessBatch(ids, { windows: 4 });
    const readAt = view.batchReadAt(batch.items) ?? clock;
    // A market the API could not compute keeps its row, with nothing in the columns of its forecasts.
    const incomplete = batch.items.some((item) => "error" in item);
    return { phase: "ready", readAt, rows: view.withFreshness(rowsAt(readAt), batch.items), hasMore, freshnessFailure: null, incomplete };
  } catch (reason) {
    return { phase: "ready", readAt: clock, rows, hasMore, freshnessFailure: failureOf(reason), incomplete: true };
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
  const name = newest === undefined ? "all" : `newest ${newest}`;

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
    const kept = attempt === 0 ? recent.peek(name) : undefined;
    if (kept !== undefined && !recent.isOld(name)) return;
    // The reader takes no signal: a response that arrives after the visitor left the page, or after
    // another attempt began, is dropped here.
    let active = true;
    const readAt = Date.now();
    void load(newest).then((loaded) => {
      const failed = loaded.phase === "error" || loaded.freshnessFailure !== null;
      // A list the visitor has is better than the news that it could not be read again: it stays.
      if (failed && kept !== undefined) return;
      // An incomplete list is read again on the next visit.
      if (loaded.phase === "ready") recent.keep(name, loaded, readAt, loaded.incomplete);
      if (active) setResult({ attempt, loaded });
    });
    return () => {
      active = false;
    };
  }, [near, newest, name, attempt]);

  // The first page of a session starts with an empty memory, so the server HTML and the first render agree.
  const kept = attempt === 0 ? recent.peek(name) : undefined;
  const loaded: Loaded | null = result !== null && result.attempt === attempt ? result.loaded : kept !== undefined ? { phase: "ready", ...kept } : null;
  const retry = () => setAttempt((n) => n + 1);
  // The whole list is at the top of its page, so it is read at once.
  useReading(loaded === null && (near || newest === undefined));

  return (
    <div ref={root}>
      {/* The stylesheet draws the longest form of the line unseen, so the time takes no new room when it arrives. */}
      <p className={`mono ${styles.notice}`} data-room={source("0000-00-00 00:00 UTC")} data-testid="live-markets-source">
        <span>{source(loaded?.phase === "ready" ? formatUnixUtc(loaded.readAt) : null)}</span>
      </p>
      {/* Fixed text, drawn with the page: it does not wait for the list. */}
      <p className={`${styles.lede} ${styles.intro}`} data-testid="live-markets-lede">
        {newest === undefined
          ? "Newest first. The 20 newest show consensus; open ones, how fresh it is. Forecasters' claims are marked (reported)."
          : "Newest first, with consensus; open ones also show how fresh it is. Forecasters' claims are marked (reported)."}
      </p>
      {loaded === null ? (
        <>
          {/* Said to assistive technology here, where going away moves nothing; the placeholder shows the same words. */}
          <p className="visually-hidden" role="status">{READING}</p>
          <noscript><p className={styles.lede}>This list needs JavaScript.</p></noscript>
          <ListSkeleton rows={newest ?? 8} filter={newest === undefined} />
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

const READING = "Reading the testnet markets from the public API.";

const source = (readAt: string | null) =>
  `Read from the public API${readAt === null ? "" : ` at ${readAt}`} · Base Sepolia testnet`;

const groupNames: Record<Filter, string> = {
  all: "All",
  early: "Not open yet",
  open: "Open",
  resolving: "Resolving",
  finished: "Finished",
};
/** The groups between open and finished are offered only when a market is in them. */
const ALWAYS: readonly Filter[] = ["all", "open", "finished"];
const nothingIn: Record<Filter, string> = {
  all: "No testnet markets yet.",
  early: "No market is waiting to open.",
  open: "No market is open right now.",
  resolving: "No market is being resolved right now.",
  finished: "No market has finished yet.",
};

function Ready({ done, newest, retry }: { done: Done; newest: number | undefined; retry: () => void }) {
  const { rows, hasMore, freshnessFailure } = done;
  const [filter, setFilter] = useState<Filter>(newest === undefined ? lastFilter : "all");
  const router = useRouter();
  const linked = rows.some((row) => row.href !== null);
  // Every row links to one page, which reads the id itself.
  useEffect(() => (linked ? whenIdle(() => router.prefetch("/markets/live")) : undefined), [linked, router]);

  if (rows.length === 0) return <p className={styles.lede} data-testid="live-markets-empty">{nothingIn.all}</p>;
  const shown = filter === "all" ? rows : rows.filter((row) => row.group === filter);
  const choose = (next: Filter) => {
    lastFilter = next;
    setFilter(next);
  };
  return (
    <>
      {hasMore && (
        <p className={styles.lede} data-testid="live-markets-more">
          {newest === undefined
            ? `Showing the first ${MAX_ROWS} testnet markets, newest of these first.`
            : `These are the newest of the first ${MAX_ROWS} testnet markets.`}
        </p>
      )}
      {freshnessFailure !== null && (
        <div className={styles.error} data-testid="live-markets-freshness-error" data-kind={freshnessFailure.kind}>
          <p>This page could not read the forecasts. {failureMessage(freshnessFailure)}</p>
          <button className={styles.button} type="button" data-testid="live-markets-retry" onClick={retry}>Try again</button>
        </div>
      )}
      {newest === undefined && (
        <div className={styles.filter} role="group" aria-label="Markets to show" data-testid="live-markets-filter">
          {(Object.keys(groupNames) as Filter[]).map((group) => {
            const inGroup = group === "all" ? rows.length : rows.filter((row) => row.group === group).length;
            if (inGroup === 0 && group !== filter && !ALWAYS.includes(group)) return null;
            return (
              <button key={group} type="button" aria-pressed={group === filter} onClick={() => choose(group)}>
                {groupNames[group]} <span className={styles.count}>{inGroup}</span>
              </button>
            );
          })}
        </div>
      )}
      {shown.length === 0 ? (
        <p className={styles.lede} role="status" data-testid="live-markets-none">{nothingIn[filter]}</p>
      ) : (
        <div className={styles.ledger}>
          <Head />
          <ol className={styles.list}>
            {shown.map((row) => (
              <Row key={row.id} row={row} />
            ))}
          </ol>
        </div>
      )}
    </>
  );
}

function Head() {
  return (
    <div className={`${styles.row} ${styles.head} mono`} aria-hidden="true">
      <span>Question</span><span>Mode</span><span>Consensus · YES</span><span>State</span><span>Freshness</span>
    </div>
  );
}

function ListSkeleton({ rows, filter }: { rows: number; filter: boolean }) {
  return (
    <Placeholder>
      {filter && <div className={styles.filter}><Bone width={260} height={44} /></div>}
      <div className={styles.ledger}>
        <Head />
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className={styles.row}>
            <div className={styles.question}>
              {i === 0 ? <p className={styles.reading}>{READING}</p> : <><Bone height="1.3em" /><Bone width="70%" height="1.3em" /></>}
            </div>
            <div className={styles.mode}><Bone width={44} height={20} /></div>
            <div className={styles.consensus}><Bone height={20} /></div>
            <div className={styles.state}><Bone height={18} width={90} /></div>
            <div className={styles.freshness}><Bone width={120} /></div>
          </div>
        ))}
      </div>
    </Placeholder>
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
  // Forecasting has ended on a market that is not open or whose close has passed, so its answers have no freshness.
  const fresh = row.group === "open" ? read : null;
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
          <span>{row.group === "open" ? "No answers yet" : "No recent answers"}</span>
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
      <span className={styles.freshness} data-testid="live-row-freshness" data-read={fresh === null ? "false" : "true"}>
        <span className="visually-hidden">Freshness: </span>
        {fresh === null ? (
          <NotShown />
        ) : fresh.level === "NONE" ? (
          <span>No answers in the latest windows</span>
        ) : (
          <>
            <span className={styles.level} data-level={fresh.level}>{levelNames[fresh.level]}</span>
            <span className={styles.sub}>{count(fresh.windowsBehind, "window", "windows")} behind</span>
            <span className={styles.sub}>{analysisWords(fresh)}</span>
          </>
        )}
      </span>
    </li>
  );
}
