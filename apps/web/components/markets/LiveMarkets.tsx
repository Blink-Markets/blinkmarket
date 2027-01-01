"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { useReading, whenIdle } from "../../lib/when-idle.ts";
import { Link } from "../Link";
import { analysisWords, formatUnixUtc, type LiveGroup, type LiveRowRead, type LiveRowView } from "../../content/market-view";
import { failureMessage, failureOf, type Failure } from "./read-failure.ts";
import { RecentReads } from "./recent-reads.ts";
import { Bone, Placeholder } from "./Skeleton";
import styles from "./LiveMarkets.module.css";

// The testnet markets read from the public API in the visitor's browser, newest first: on /markets the newest
// 100, and older ones a page at a time when the visitor asks; on the home page the newest few. The page gives
// the heading.
// The reader and the mapper bring zod and the schemas (about 100 KB gzipped), so they are loaded with
// import() once the list is near the screen: the rest of the page renders without that chunk, and a
// visitor who never gets this far never downloads it and makes no request. Only a title from a market's
// spec is shown, as text; the one link is the internal live market page, built from a validated id.
// The last result stays in memory: a visitor who comes back from a market finds the list as it was, and it is
// read again in the background when it is old.
// The head row is hidden from assistive technology and below 1024 px, so each value of a row carries
// its own visually hidden label.

/** The rows of one page of the whole list: the most the route gives at once. */
const PAGE_ROWS = 100;
/** How far below the screen the list starts to load. */
const NEAR = "400px";

/** Rows that follow one another, newest first; `next` asks for those older than these, and is null when none are. */
type Run = { rows: LiveRowView[]; next: string | null };
/**
 * `readAt` is when the list was read, in unix seconds: the API's clock, or the visitor's when the API gave none.
 * `incomplete` says that the forecasts of a row, or of all, could not be read.
 */
type Done = Run & { readAt: number; freshnessFailure: Failure | null; incomplete: boolean };
type Loaded = ({ phase: "error" } & Failure) | ({ phase: "ready" } & Done);
type Filter = "all" | LiveGroup;

/** One result for the home page's list and one for the whole list. */
const recent = new RecentReads<Done>(2);
/** The group the visitor last chose on the whole list. */
let lastFilter: Filter = "all";

const modules = () => Promise.all([import("../../lib/api/reader.ts"), import("../../lib/api/to-view.ts")]);

/** `items`, and those of `older` that come after its last one: a market is never listed twice. */
function followedBy<T>(items: readonly T[], older: readonly T[], id: (item: T) => string): T[] {
  const last = items.at(-1);
  return [...items, ...(last === undefined ? older : older.filter((item) => BigInt(id(item)) < BigInt(id(last))))];
}
const rowId = (row: LiveRowView) => row.id;

/**
 * Reads the newest markets: one page, or as many as it takes to reach `oldest`, the last market that was listed
 * before, and then no further than it.
 */
async function load(newest: number | undefined, oldest: string | undefined): Promise<Loaded> {
  let reader: typeof import("../../lib/api/reader.ts");
  let view: typeof import("../../lib/api/to-view.ts");
  try {
    [reader, view] = await modules();
  } catch {
    // The chunk itself could not be fetched: for the visitor that is the same as an API that cannot be reached.
    return { phase: "error", kind: "UNREACHABLE" };
  }

  const clock = Math.floor(Date.now() / 1000);
  let items: Awaited<ReturnType<typeof reader.listMarkets>>["items"] = [];
  let next: string | null = null;
  const marketId = (item: (typeof items)[number]) => item.market.marketId;
  try {
    for (;;) {
      const page: Awaited<ReturnType<typeof reader.listMarkets>> = await reader.listMarkets({ order: "desc", limit: newest ?? PAGE_ROWS, ...(next === null ? {} : { after: next }) });
      const read = items.length;
      items = followedBy(items, page.items, marketId);
      next = page.next;
      // A page that brings nothing ends the reading too, whatever it says comes after it.
      if (next === null || oldest === undefined || items.length === read || BigInt(marketId(items.at(-1)!)) <= BigInt(oldest)) break;
    }
  } catch (reason) {
    return { phase: "error", ...failureOf(reason) };
  }
  if (oldest !== undefined) {
    // New markets move the old ones down a page: what was read past the last one listed is left for "Load older".
    const kept = items.filter((item) => BigInt(marketId(item)) >= BigInt(oldest));
    if (kept.length > 0 && kept.length < items.length) {
      items = kept;
      next = marketId(kept.at(-1)!);
    }
  }
  const rowsAt = (readAt: number) => view.toLiveRows(items, readAt, "desc");
  const rows = rowsAt(clock);
  const ids = view.idsToRead(rows);
  if (ids.length === 0) return { phase: "ready", readAt: clock, rows, next, freshnessFailure: null, incomplete: false };
  try {
    // One request for the newest 20 rows shown; no other freshness request is made.
    const batch = await reader.getFreshnessBatch(ids, { windows: 4 });
    const readAt = view.batchReadAt(batch.items) ?? clock;
    // A market the API could not compute keeps its row, with nothing in the columns of its forecasts.
    const incomplete = batch.items.some((item) => "error" in item);
    return { phase: "ready", readAt, rows: view.withFreshness(rowsAt(readAt), batch.items), next, freshnessFailure: null, incomplete };
  } catch (reason) {
    return { phase: "ready", readAt: clock, rows, next, freshnessFailure: failureOf(reason), incomplete: true };
  }
}

/** One page of markets older than `after`. They are past the newest 20, so nothing is asked about their forecasts. */
async function loadOlder(after: string, readAt: number): Promise<Run | Failure> {
  try {
    const [reader, view] = await modules();
    const page = await reader.listMarkets({ order: "desc", limit: PAGE_ROWS, after });
    return { rows: view.toLiveRows(page.items, readAt, "desc"), next: page.next };
  } catch (reason) {
    return failureOf(reason);
  }
}

/**
 * `list` with an older page. The list may have been read anew since the page was asked for, and then reaches at
 * least as far as before: what the page repeats is left out.
 */
function withPage(list: Done, page: Run): Done {
  const rows = followedBy(list.rows, page.rows, rowId);
  // A page that brings nothing new says nothing about what comes after the list, unless it is the last one.
  return rows.length === list.rows.length && page.next !== null ? list : { ...list, rows, next: page.next };
}

/** `fresh`, a list just read, with the older rows that were added to the one shown while it was read. */
function withOlderRows(fresh: Done, shown: Done): Done {
  if (fresh.next === null) return fresh;
  const rows = followedBy(fresh.rows, shown.rows, rowId);
  return rows.length === fresh.rows.length ? fresh : { ...fresh, rows, next: shown.next };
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
    // The whole list is read again as far as it was loaded. The home page's holds its newest rows and no more.
    const whole = newest === undefined;
    const oldest = whole ? recent.peek(name)?.rows.at(-1)?.id : undefined;
    void load(newest, oldest).then((read) => {
      const failed = read.phase === "error" || read.freshnessFailure !== null;
      // A list the visitor has is better than the news that it could not be read again: it stays.
      if (failed && kept !== undefined) return;
      const shown = recent.peek(name);
      let loaded: Loaded = read;
      if (read.phase === "error") {
        // One that nobody waits for says nothing over a list that a later read may have filled.
        if (active && shown !== undefined) {
          // A retry of the forecasts that cannot read the list again: the rows stay, as old as they were, under
          // the news of the failure.
          const { phase: _, ...freshnessFailure } = read;
          const stays = { ...shown, freshnessFailure };
          recent.add(name, stays);
          loaded = { phase: "ready", ...stays };
        }
      } else {
        const list = whole && shown !== undefined ? withOlderRows(read, shown) : read;
        // An incomplete list is read again on the next visit.
        recent.keep(name, list, readAt, list.incomplete);
        loaded = { ...read, ...list };
      }
      if (active) setResult({ attempt, loaded });
    });
    return () => {
      active = false;
    };
  }, [near, newest, name, attempt]);

  // The first page of a session starts with an empty memory, so the server HTML and the first render agree. The
  // rows that are there stay while they are read again.
  const kept = recent.peek(name);
  const current = result !== null && result.attempt === attempt;
  const loaded: Loaded | null = current ? result.loaded : kept !== undefined ? { phase: "ready", ...kept } : null;
  const retrying = attempt > 0 && !current;
  const retry = () => setAttempt((n) => n + 1);
  // A page of older markets joins the list as it is now, and leaves it as old as it was.
  const addOlder = (page: Run) => {
    const list = recent.peek(name);
    if (list === undefined) return;
    const added = withPage(list, page);
    recent.add(name, added);
    // The result stays that of the attempt it was read for: a retry may still be running, or have ended since the press.
    setResult((was) => ({ attempt: was?.attempt ?? 0, loaded: { phase: "ready", ...added } }));
  };
  // The whole list is at the top of its page, so it is read at once.
  useReading(loaded === null && (near || newest === undefined));

  return (
    <div ref={root}>
      {/* The stylesheet draws the longest form of the line unseen, so the time takes no new room when it arrives. */}
      <p className={`mono ${styles.notice}`} data-room={source("0000-00-00 00:00 UTC")} data-testid="live-markets-source">
        <span>{source(loaded?.phase === "ready" ? formatUnixUtc(loaded.readAt) : null)}</span>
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
        <Ready done={loaded} newest={newest} retrying={retrying} retry={retry} addOlder={addOlder} />
      )}
    </div>
  );
}

const READING = "Reading the testnet markets from the public API.";

/** Nothing to say before the list is there, or when it could not be read. */
const source = (readAt: string | null) => (readAt === null ? "" : `Updated ${readAt}`);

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

type ReadyProps = { done: Done; newest: number | undefined; retrying: boolean; retry: () => void; addOlder: (page: Run) => void };

function Ready({ done, newest, retrying, retry, addOlder }: ReadyProps) {
  const { rows, next, freshnessFailure } = done;
  const [filter, setFilter] = useState<Filter>(newest === undefined ? lastFilter : "all");
  const router = useRouter();
  const linked = rows.some((row) => row.href !== null);
  // Every row links to one page, which reads the id itself.
  useEffect(() => (linked ? whenIdle(() => router.prefetch("/markets/live")) : undefined), [linked, router]);

  // What "Load older" brought is said once it is in the list.
  const [asked, setAsked] = useState(false);
  // When the focus on the button is to go on to what came, this holds how many rows there were before.
  const handOff = useRef<number | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const shown = filter === "all" ? rows : rows.filter((row) => row.group === filter);
  useLayoutEffect(() => {
    const had = handOff.current;
    if (had === null) return;
    handOff.current = null;
    const came = new Set(rows.slice(had).map((row) => row.id));
    // The first row that came; where the chosen group has none of them, the last one shown.
    const items = [...(list.current?.querySelectorAll("li") ?? [])];
    const row = items[shown.findIndex((one) => came.has(one.id))] ?? items.at(-1);
    // With no row of the group at all, the button keeps the focus while it is there, and then the words that say so.
    const target = row ?? (next === null ? list.current?.querySelector("p") : null);
    if (!target) return;
    // What has no link is made able to take the focus only now, so that a click never draws a ring around it.
    (target.querySelector("a") ?? Object.assign(target, { tabIndex: -1 })).focus({ preventScroll: true });
  });

  if (rows.length === 0) return <p className={styles.lede} data-testid="live-markets-empty">{nothingIn.all}</p>;
  const choose = (group: Filter) => {
    lastFilter = group;
    setFilter(group);
  };
  return (
    <>
      {freshnessFailure !== null && (
        <div className={styles.error} data-testid="live-markets-freshness-error" data-kind={freshnessFailure.kind}>
          <p>This page could not read the forecasts. {failureMessage(freshnessFailure)}</p>
          <button className={styles.button} type="button" aria-disabled={retrying} data-testid="live-markets-retry" onClick={retrying ? undefined : retry}>
            {retrying ? "Reading the forecasts…" : "Try again"}
          </button>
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
      <div ref={list}>
        {shown.length === 0 ? (
          <p className={styles.lede} role="status" data-testid="live-markets-none">
            {next === null ? nothingIn[filter] : `None of the newest ${rows.length} markets is in this group.`}
          </p>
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
      </div>
      {newest === undefined && (
        <>
          {next !== null && (
            <Older
              after={next}
              count={rows.length}
              readAt={done.readAt}
              onPage={(page) => {
                setAsked(true);
                addOlder(page);
              }}
              onHandOn={() => (handOff.current = rows.length)}
            />
          )}
          {/* The line above the button goes with it, so what was loaded is announced from here, where it stays. */}
          <p className="visually-hidden" aria-live="polite" data-testid="live-markets-said">
            {!asked ? "" : next === null ? `All ${rows.length} testnet markets are shown.` : shownWords(rows.length)}
          </p>
        </>
      )}
    </>
  );
}

const shownWords = (rows: number) => `The newest ${rows} testnet markets are shown.`;

type OlderProps = {
  after: string;
  /** The rows loaded so far. */
  count: number;
  readAt: number;
  onPage: (page: Run) => void;
  /** A page is about to be listed while the button has the focus, which is to go on to what came. */
  onHandOn: () => void;
};

/** The end of a list that has older markets: how many are shown, and the button that reads the next page of them. */
function Older({ after, count, readAt, onPage, onHandOn }: OlderProps) {
  const [reading, setReading] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const busy = useRef(false);
  const here = useRef(false);
  // The page arrives in a later render than the press: what it is handed to must be of that time.
  const handOn = useRef(onHandOn);
  handOn.current = onHandOn;
  useLayoutEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  const press = () => {
    // aria-disabled keeps the focus on the button, but does not stop a press.
    if (busy.current) return;
    busy.current = true;
    setReading(true);
    setFailure(null);
    void loadOlder(after, readAt).then((page) => {
      busy.current = false;
      // The visitor has left the list, or it is being read from the start: the page is not wanted any more.
      if (!here.current) return;
      setReading(false);
      if ("kind" in page) {
        setFailure(page);
        return;
      }
      // Only the focus that is on the button moves: what the visitor has moved elsewhere stays.
      if (document.activeElement === button.current) handOn.current();
      onPage(page);
    });
  };

  return (
    <div className={styles.older}>
      <p data-testid="live-markets-more">{shownWords(count)}</p>
      <p className={styles.olderError} aria-live="polite" data-testid="live-markets-older-error">
        {failure === null ? "" : `This page could not read older markets. ${failureMessage(failure)}`}
      </p>
      <button ref={button} className={styles.button} type="button" aria-disabled={reading} data-testid="live-markets-older" onClick={press}>
        {reading ? "Reading older markets…" : failure !== null ? "Try again" : "Load older"}
      </button>
    </div>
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
