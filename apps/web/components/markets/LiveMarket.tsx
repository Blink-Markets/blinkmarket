"use client";

import { Fragment, useEffect, useState, type CSSProperties } from "react";
import { useSearchParams } from "next/navigation";
import { useReading } from "../../lib/when-idle.ts";
import { Link } from "../Link";
import { addressParts, formatUnixLocal, formatUnixUtc, isShortQuestion, type WindowView } from "../../content/market-view";
import { getFreshness, getMarket, isMarketId, listForecastWindows } from "../../lib/api/reader.ts";
import { stateLabel, toWindowViews } from "../../lib/api/to-view.ts";
import { EvidenceChanges } from "./EvidenceChanges";
import { ForecastChart } from "./ForecastChart";
import { ForecastReasoning, type WindowList } from "./ForecastReasoning";
import { FreshnessLine } from "./FreshnessLine";
import { Crumb, MarketSkeleton } from "./MarketSkeleton";
import { failureMessage, failureOf, type Failure } from "./read-failure.ts";
import { RecentReads } from "./recent-reads.ts";
import styles from "./LiveMarket.module.css";

// A market read from the public API in the visitor's browser: the market, its spec and its closed
// forecast windows. The pre-built page is a shell; this component fills it. Everything shown is what the
// API returned, and what forecasters reported is marked "(reported)". No address from the API (a source
// named by a forecaster or by the market's spec) is ever drawn as a link. The market,
// its freshness and its window list are read at once; ForecastReasoning then reads the answers of a closed
// window and their notes itself. A market opened again is drawn from memory and read again when that is old.

type Market = Awaited<ReturnType<typeof getMarket>>;
type Freshness = Awaited<ReturnType<typeof getFreshness>>;

// A market whose windows could not be read is still shown: a freshness 404 does not say the market is missing.
// `readAt` is when the read of the market and its freshness began, in ms on the visitor's clock.
type Shown = { market: Market; freshness: Freshness | null; freshnessFailure: Failure | null; list: WindowList; readAt: number };

type Loaded = { phase: "notFound" } | ({ phase: "error" } & Failure) | ({ phase: "ready" } & Shown);

/** The markets opened last: one opened again is drawn from here at once. */
const recent = new RecentReads<Shown>(10);

const readList = (id: string): Promise<NonNullable<WindowList>> =>
  listForecastWindows(id).then((windows) => ({ windows }), (reason: unknown) => ({ failure: failureOf(reason) }));

/** Keeps what was read. A read in which something failed is incomplete, so the next visit reads again. */
function keep(id: string, shown: Shown) {
  const complete = shown.freshnessFailure === null && shown.list !== null && "windows" in shown.list;
  recent.keep(id, shown, shown.readAt, !complete);
}

/** Reads a market with its freshness and its window list, all at once. `emit` gets the page before the list, when the list is slower. */
async function load(id: string, emit: (loaded: Loaded) => void): Promise<void> {
  const readAt = Date.now();
  const pending = readList(id);
  const [market, freshness] = await Promise.allSettled([getMarket(id), getFreshness(id)]);
  if (market.status === "rejected") {
    const f = failureOf(market.reason);
    emit(f.kind === "NOT_FOUND" ? { phase: "notFound" } : { phase: "error", ...f });
    return;
  }
  const shown: Shown =
    freshness.status === "fulfilled"
      ? { market: market.value, freshness: freshness.value, freshnessFailure: null, list: null, readAt }
      : { market: market.value, freshness: null, freshnessFailure: failureOf(freshness.reason), list: null, readAt };
  emit({ phase: "ready", ...shown });
  const list = await pending;
  keep(id, { ...shown, list });
  emit({ phase: "ready", ...shown, list });
}

/** Reads a kept market again. Nothing is emitted before all of it has been read, and nothing when it could not be. */
async function refresh(id: string, kept: Shown, emit: (loaded: Loaded) => void): Promise<void> {
  const readAt = Date.now();
  const [market, freshness, list] = await Promise.allSettled([getMarket(id), getFreshness(id), listForecastWindows(id)]);
  if (market.status === "rejected" || freshness.status === "rejected" || list.status === "rejected") return;
  // The same list stays the same object, so the answers already drawn are not read again.
  const same = kept.list !== null && "windows" in kept.list && JSON.stringify(kept.list.windows) === JSON.stringify(list.value);
  const shown: Shown = { market: market.value, freshness: freshness.value, freshnessFailure: null, list: same ? kept.list : { windows: list.value }, readAt };
  keep(id, shown);
  emit({ phase: "ready", ...shown });
}

const time = (seconds: number, toSeconds = false) => formatUnixUtc(seconds, toSeconds) ?? "Not available";
const pct = (v: number) => `${v.toFixed(1)}%`;

// A market opened or reloaded at "#res-h" has no such section until the API has answered, after the browser
// has looked for it. So the page goes there itself, once for the load of the document, and not
// once the visitor has done anything (leaving the market takes a click or a key, so Back never jumps).
let toRules = false;
let reloaded = false;
if (typeof window !== "undefined") {
  const type = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type;
  toRules = type !== "back_forward";
  reloaded = type === "reload";
  for (const event of ["wheel", "touchstart", "keydown", "pointerdown"]) {
    window.addEventListener(event, () => (toRules = false), { once: true, passive: true });
  }
}

/** The sources shown with the facts; "How it resolves" lists them all. */
const FACT_SOURCES = 2;

/** A source's path, which may break before each slash but the first: a break there would leave an empty line. */
function Path({ path }: { path: string }) {
  return path.split("/").map((part, i) => (
    <Fragment key={i}>
      {i > 1 && <wbr />}
      {i > 0 && "/"}
      {part}
    </Fragment>
  ));
}

/** The short code at the front of a spec error ("INVALID_SPEC: title: ..." gives "INVALID_SPEC"), or null. */
function reasonCode(error: string): string | null {
  const match = /^[A-Z][A-Z_]{0,39}/.exec(error);
  return match === null ? null : match[0];
}

export function LiveMarket() {
  const id = useSearchParams().get("id");
  const valid = id !== null && isMarketId(id);
  // "Try again" counts for the id it was pressed on.
  const [retried, setRetried] = useState({ id, times: 0 });
  const attempt = retried.id === id ? retried.times : 0;
  // A result belongs to the id and the attempt it was requested for; one for another pair is stale.
  const [result, setResult] = useState<{ key: string; loaded: Loaded } | null>(null);
  const key = `${id}#${attempt}`;
  // A result is dropped once its id is left: on the way back the memory is drawn, which may hold a read that
  // ended in the meantime.
  if (result !== null && result.key !== key) setResult(null);

  useEffect(() => {
    if (!valid) return;
    const kept = attempt === 0 ? recent.peek(id) : undefined;
    if (kept !== undefined && !recent.isOld(id)) return;
    // The reader takes no signal: a response that arrives after the id changed or the page was left is dropped here.
    let active = true;
    const emit = (loaded: Loaded) => {
      if (active) setResult({ key, loaded });
    };
    void (kept === undefined ? load(id, emit) : refresh(id, kept, emit));
    return () => {
      active = false;
    };
  }, [id, valid, key, attempt]);

  // The first page of a session starts with an empty memory, so the server HTML and the first render agree.
  const kept = valid && attempt === 0 ? recent.peek(id) : undefined;
  const loaded: Loaded | null = result !== null && result.key === key ? result.loaded : kept !== undefined ? { phase: "ready", ...kept } : null;
  const retry = () => setRetried({ id, times: attempt + 1 });
  useReading(valid && (loaded === null || (loaded.phase === "ready" && loaded.list === null)));

  if (!valid) return <NotFound />;
  if (loaded === null) return <MarketSkeleton id={id} status="Reading the market from the public API." />;
  if (loaded.phase === "notFound") return <NotFound />;
  if (loaded.phase === "error") {
    return (
      <div className={`container ${styles.page}`}>
        <Crumb id={id} />
        <h1 className={styles.title}>Testnet market {id}</h1>
        <div className={styles.error} data-testid="live-error" data-kind={loaded.kind}>
          <p>{failureMessage(loaded)}</p>
          <button className={styles.button} type="button" data-testid="live-retry" onClick={retry}>Try again</button>
        </div>
      </div>
    );
  }
  const retryList = () => {
    const { phase: _phase, ...shown } = loaded;
    setResult({ key, loaded: { ...loaded, list: null } });
    void readList(id).then((list) => {
      // The market keeps the time of its own read, so a refresh that began later still replaces it.
      keep(id, { ...shown, list });
      // A refresh may have read the list in the meantime: then this one changes nothing.
      setResult((now) => (now !== null && now.key === key && now.loaded.phase === "ready" && now.loaded.list === null ? { key, loaded: { ...now.loaded, list } } : now));
    });
  };
  return <Ready id={id} shown={loaded} retry={retry} retryList={retryList} />;
}

function NotFound() {
  return (
    <div className={`container ${styles.page}`}>
      <Crumb id={null} />
      <h1 className={styles.title}>Testnet market</h1>
      <div className={styles.error} data-testid="live-not-found">
        <p>No testnet market with this id.</p>
        <p><Link href="/markets">Back to Markets</Link></p>
      </div>
    </div>
  );
}

function Ready({ id, shown, retry, retryList }: { id: string; shown: Shown; retry: () => void; retryList: () => void }) {
  const { market, freshness, freshnessFailure, list } = shown;
  const m = market.market;
  const spec = market.spec;
  const windows: WindowView[] = freshness === null ? [] : toWindowViews(freshness);
  const latest = windows.at(-1);
  const answered = [...windows].reverse().find((w) => w.consensus !== null);
  const consensus = answered?.consensus ?? null;
  // A market stays OPEN after closeAt until a proposal arrives, but forecasting ends at close: the
  // freshness level shows only while the state is OPEN and the API's clock (unix seconds) is before closeAt.
  const open = m.state === "OPEN" && freshness !== null && freshness.asOf < m.closeAt;
  // The API's clock, or the visitor's when the freshness did not load.
  const readAt = freshness === null ? Math.floor(shown.readAt / 1000) : freshness.asOf;
  const asOf = freshness === null ? null : formatUnixUtc(freshness.asOf);
  const code = spec.ok ? null : reasonCode(spec.error);
  const sources = spec.ok ? spec.spec.sources.flatMap((url) => addressParts(url) ?? []) : [];
  const closeLocal = formatUnixLocal(m.closeAt);
  const closeLocalToSeconds = formatUnixLocal(m.closeAt, true);
  useEffect(() => {
    if (!toRules) return;
    toRules = false;
    // A page scrolled meanwhile (by the scrollbar, say) stays. After a reload it is the browser that scrolls:
    // it puts back what it can of the old position in a page that is still short.
    if (window.location.hash === "#res-h" && (reloaded || window.scrollY === 0)) document.getElementById("res-h")?.scrollIntoView();
  }, []);

  return (
    <div className={`container ${styles.page}`}>
      <Crumb id={id} />
      <div className={styles.tags}>
        <span className="tag">{m.replay ? "REPLAY" : "LIVE"}</span>
        <span className={`mono ${styles.notice}`} data-testid="live-source">
          {asOf === null ? "Read from the public API" : `Read from the public API at ${asOf}`} · Base Sepolia testnet
        </span>
      </div>
      <h1 className={styles.title}>{spec.ok ? spec.spec.title : `Market ${id}`}</h1>
      {!spec.ok ? (
        <p className={styles.question} data-testid="live-spec-error">
          The market spec could not be read{code === null ? "" : ` (${code})`}.
        </p>
      ) : isShortQuestion(spec.spec.question) ? (
        <p className={styles.question} data-testid="live-question">{spec.spec.question}</p>
      ) : (
        <p className={styles.question}>
          <a href="#res-h">Full question and rules</a>
        </p>
      )}

      <div className={styles.facts} data-testid="live-facts">
        <div className={styles.fact}>
          <span className={`mono ${styles.label}`}>Agent consensus · YES</span>
          {freshness === null ? (
            <span className={styles.val}>Not available</span>
          ) : consensus === null ? (
            <span className={styles.val} data-testid="live-consensus">No answers yet</span>
          ) : (
            <>
              <span className={styles.big} data-testid="live-consensus">{pct(consensus)}</span>
              <div className={styles.meter} aria-hidden="true">
                <span className={styles.fill} style={{ width: pct(consensus) }} />
                <i className={styles.marker} style={{ "--p": consensus / 100 } as CSSProperties} />
              </div>
            </>
          )}
          <span className={styles.sub}>Track-record-weighted consensus of signed agent forecasts. Not a price.</span>
          {answered !== undefined && answered !== latest && <span className={styles.sub}>From the window of {answered.date}</span>}
          {freshness !== null &&
            (latest === undefined ? (
              <p className={styles.sub}>No forecast window has closed yet.</p>
            ) : (
              <FreshnessLine
                freshness={open ? freshness : null}
                open={open}
                lastWindow={latest.date}
                changedSources={latest.changes.length + latest.changesOmitted}
              />
            ))}
        </div>
        <div className={styles.fact}>
          <span className={`mono ${styles.label}`}>State</span>
          <span className={styles.val} data-testid="live-state">{stateLabel(m, readAt)}</span>
        </div>
        <div className={styles.fact} data-testid="live-fact-close">
          <span className={`mono ${styles.label}`}>Close</span>
          <span className={styles.date}>{time(m.closeAt)}</span>
          {closeLocal !== null && <span className={styles.sub} data-testid="live-close-local">{closeLocal}</span>}
        </div>
        {sources.length > 0 && (
          <div className={styles.fact} data-testid="live-fact-source">
            <span className={`mono ${styles.label}`}>Source</span>
            {sources.slice(0, FACT_SOURCES).map((source, i) => (
              <span key={i} className={styles.address}>
                <span className={styles.date} data-testid="live-source-host">{source.host}</span>
                {source.path !== "" && <span className={styles.sub} data-testid="live-source-path"><Path path={source.path} /></span>}
              </span>
            ))}
            {sources.length > FACT_SOURCES && <span className={styles.sub}>and {sources.length - FACT_SOURCES} more</span>}
          </div>
        )}
      </div>

      {freshnessFailure !== null && (
        <section className={`${styles.section} ${styles.first}`} aria-labelledby="fc-h">
          <h2 id="fc-h" className={styles.h2}>Forecast history</h2>
          <div className={styles.error} data-testid="live-freshness-error" data-kind={freshnessFailure.kind}>
            <p>This page could not read the forecast windows. {failureMessage(freshnessFailure)}</p>
            <button className={styles.button} type="button" data-testid="live-retry" onClick={retry}>Try again</button>
          </div>
        </section>
      )}

      {freshness !== null && (
        <>
          <section className={`${styles.section} ${styles.first}`} aria-labelledby="fc-h">
            {windows.length === 0 ? (
              <>
                <h2 id="fc-h" className={styles.h2}>Forecast history</h2>
                <p className={styles.lede}>No forecast window has closed yet.</p>
              </>
            ) : (
              <ForecastChart windows={windows} />
            )}
          </section>
          <section className={styles.section} aria-labelledby="why-h">
            <h2 id="why-h" className={styles.h2}>Forecasts and reasoning</h2>
            <ForecastReasoning key={id} id={id} windows={freshness.windows} list={list} retry={retryList} />
          </section>
          <section className={styles.section} aria-labelledby="changes-h">
            <h2 id="changes-h" className={styles.h2}>What changed</h2>
            <EvidenceChanges windows={windows} />
          </section>
        </>
      )}

      <section className={styles.section} aria-labelledby="res-h">
        {/* The link at the top of the page lands here, and the focus moves with it. */}
        <h2 id="res-h" className={`${styles.h2} ${styles.target}`} tabIndex={-1}>How it resolves</h2>
        <p className={styles.lede}>A proposer posts a bond with its result. A challenger can dispute it; jurors vote by commit and reveal, and a keeper can settle and finalize after the relevant deadlines.</p>
        <dl className={styles.kv}>
          {spec.ok && (
            <>
              <dt>Full question</dt><dd data-testid="live-full-question">{spec.spec.question}</dd>
              <dt>Resolves YES</dt><dd>{spec.spec.resolution.yes}</dd>
              <dt>Resolves NO</dt><dd>{spec.spec.resolution.no}</dd>
              {spec.spec.resolution.invalid !== undefined && <><dt>Resolves INVALID</dt><dd>{spec.spec.resolution.invalid}</dd></>}
            </>
          )}
          {sources.length > 0 && (
            <>
              <dt>Sources named</dt>
              <dd>
                <ul className={styles.sources}>
                  {sources.map((source, i) => <li key={i}><code>{source.host}{source.path}</code></li>)}
                </ul>
              </dd>
            </>
          )}
          {/* To the second: these decide the result. */}
          <dt>Close</dt>
          <dd>
            {time(m.closeAt, true)}
            {closeLocalToSeconds !== null && <span className={styles.local} data-testid="live-close-local">{closeLocalToSeconds}</span>}
          </dd>
          <dt>Proposal deadline</dt><dd>{time(m.proposalDeadline, true)}</dd>
          <dt>Hard deadline</dt><dd>{time(m.hardDeadline, true)}</dd>
        </dl>
      </section>
    </div>
  );
}
