"use client";

import { useEffect, useState, type CSSProperties } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { formatUnixUtc, type WindowView } from "../../content/market-view";
import { ReaderError, getFreshness, getMarket, isMarketId, type ReaderErrorKind } from "../../lib/api/reader.ts";
import { toWindowViews } from "../../lib/api/to-view.ts";
import { EvidenceChanges } from "./EvidenceChanges";
import { ForecastChart } from "./ForecastChart";
import { FreshnessLine } from "./FreshnessLine";
import styles from "./LiveMarket.module.css";

// A market read from the public API in the visitor's browser: the market, its spec and its closed
// forecast windows. The pre-built page is a shell; this component fills it. Everything shown is what the
// API returned, and what forecasters reported is marked "(reported)". No address from the API (a source
// named by a forecaster or by the market's spec) is ever drawn as a link.

type Market = Awaited<ReturnType<typeof getMarket>>;
type Freshness = Awaited<ReturnType<typeof getFreshness>>;

type Failure = { kind: ReaderErrorKind; retryAfterSeconds?: number | undefined };
type Loaded =
  | { phase: "notFound" }
  | ({ phase: "error" } & Failure)
  // A market whose windows could not be read is still shown: a freshness 404 does not say the market is missing.
  | { phase: "ready"; market: Market; freshness: Freshness | null; freshnessFailure: Failure | null };

function failure(reason: unknown): Failure {
  return reason instanceof ReaderError
    ? { kind: reason.kind, retryAfterSeconds: reason.retryAfterSeconds }
    : { kind: "UNREACHABLE" };
}

async function load(id: string): Promise<Loaded> {
  const [market, freshness] = await Promise.allSettled([getMarket(id), getFreshness(id)]);
  if (market.status === "rejected") {
    const f = failure(market.reason);
    return f.kind === "NOT_FOUND" ? { phase: "notFound" } : { phase: "error", ...f };
  }
  return freshness.status === "fulfilled"
    ? { phase: "ready", market: market.value, freshness: freshness.value, freshnessFailure: null }
    : { phase: "ready", market: market.value, freshness: null, freshnessFailure: failure(freshness.reason) };
}

function message({ kind, retryAfterSeconds }: Failure): string {
  switch (kind) {
    case "UNREACHABLE":
      return "The API could not be reached.";
    case "RATE_LIMITED":
      return retryAfterSeconds === undefined
        ? "The API is busy; try again shortly."
        : `The API is busy; try again in ${retryAfterSeconds} ${retryAfterSeconds === 1 ? "second" : "seconds"}.`;
    case "NOT_FOUND":
      return "The API did not return forecast windows for this market.";
    case "SERVER":
      return "The API returned an error.";
    case "INVALID":
      return "The API returned a response this page could not read.";
  }
}

const stateNames: Record<Market["market"]["state"], string> = {
  PENDING: "Pending",
  OPEN: "Open",
  PROPOSED: "Proposed",
  DISPUTED: "Disputed",
  FINAL: "Final",
  CANCELLED: "Cancelled",
};

const time = (seconds: number) => formatUnixUtc(seconds) ?? "Not available";
const pct = (v: number) => `${v.toFixed(1)}%`;

/** A source address as host and path text (no query, no fragment); never a link. */
function addressText(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return "";
  }
}

/** The short code at the front of a spec error ("INVALID_SPEC: title: ..." gives "INVALID_SPEC"), or null. */
function reasonCode(error: string): string | null {
  const match = /^[A-Z][A-Z_]{0,39}/.exec(error);
  return match === null ? null : match[0];
}

function Crumb({ id }: { id: string | null }) {
  return (
    <p className={`mono ${styles.crumb}`}>
      <Link href="/markets">Markets</Link> / {id === null ? "Testnet market" : `Testnet market ${id}`}
    </p>
  );
}

export function LiveMarket() {
  const id = useSearchParams().get("id");
  const valid = id !== null && isMarketId(id);
  const [attempt, setAttempt] = useState(0);
  // A result belongs to the id and the attempt it was requested for; one for another pair is stale.
  const [result, setResult] = useState<{ key: string; loaded: Loaded } | null>(null);
  const key = `${id}#${attempt}`;

  useEffect(() => {
    if (!valid) return;
    // The reader takes no signal: a response that arrives after the id changed or the page was left is dropped here.
    let active = true;
    void load(id).then((loaded) => {
      if (active) setResult({ key, loaded });
    });
    return () => {
      active = false;
    };
  }, [id, valid, key]);

  if (!valid) return <NotFound />;
  const loaded = result !== null && result.key === key ? result.loaded : null;
  const retry = () => setAttempt((n) => n + 1);

  if (loaded === null) {
    return (
      <div className={`container ${styles.page}`}>
        <Crumb id={id} />
        <h1 className={styles.title}>Testnet market {id}</h1>
        <p className={styles.lede} role="status">Reading the market from the public API.</p>
      </div>
    );
  }
  if (loaded.phase === "notFound") return <NotFound />;
  if (loaded.phase === "error") {
    return (
      <div className={`container ${styles.page}`}>
        <Crumb id={id} />
        <h1 className={styles.title}>Testnet market {id}</h1>
        <div className={styles.error} data-testid="live-error" data-kind={loaded.kind}>
          <p>{message(loaded)}</p>
          <button className={styles.button} type="button" data-testid="live-retry" onClick={retry}>Try again</button>
        </div>
      </div>
    );
  }
  return <Ready id={id} market={loaded.market} freshness={loaded.freshness} freshnessFailure={loaded.freshnessFailure} retry={retry} />;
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

function Ready({ id, market, freshness, freshnessFailure, retry }: {
  id: string;
  market: Market;
  freshness: Freshness | null;
  freshnessFailure: Failure | null;
  retry: () => void;
}) {
  const m = market.market;
  const spec = market.spec;
  const windows: WindowView[] = freshness === null ? [] : toWindowViews(freshness);
  const latest = windows.at(-1);
  const answered = [...windows].reverse().find((w) => w.consensus !== null);
  const consensus = answered?.consensus ?? null;
  // A market stays OPEN after closeAt until a proposal arrives, but forecasting ends at close: the
  // freshness level shows only while the state is OPEN and the API's clock (unix seconds) is before closeAt.
  const open = m.state === "OPEN" && freshness !== null && freshness.asOf < m.closeAt;
  const asOf = freshness === null ? null : formatUnixUtc(freshness.asOf);
  const code = spec.ok ? null : reasonCode(spec.error);
  const sources = spec.ok ? spec.spec.sources.map(addressText).filter((s) => s !== "") : [];

  return (
    <div className={`container ${styles.page}`}>
      <Crumb id={id} />
      <div className={styles.tags}>
        <span className="tag">{m.replay ? "REPLAY" : "LIVE"}</span>
        <span className={`mono ${styles.notice}`} data-testid="live-source">
          {asOf === null ? "Read from the public API" : `Read from the public API at ${asOf}`} · Base Sepolia testnet · Test assets have no value
        </span>
      </div>
      <h1 className={styles.title}>{spec.ok ? spec.spec.title : `Market ${id}`}</h1>
      {spec.ok ? (
        <p className={styles.question}>{spec.spec.question}</p>
      ) : (
        <p className={styles.question} data-testid="live-spec-error">
          The market spec could not be read{code === null ? "" : ` (${code})`}.
        </p>
      )}

      <div className={styles.facts}>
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
                changedSources={latest.changes.length + (latest.changesOmitted ?? 0)}
              />
            ))}
        </div>
        <div className={styles.fact}>
          <span className={`mono ${styles.label}`}>State</span>
          <span className={styles.val}>{m.state === "FINAL" && m.finalOutcome !== null ? `Final · ${m.finalOutcome}` : stateNames[m.state]}</span>
        </div>
        <div className={styles.fact}>
          <span className={`mono ${styles.label}`}>Close</span>
          <span className={styles.date}>{time(m.closeAt)}</span>
        </div>
        <div className={styles.fact}>
          <span className={`mono ${styles.label}`}>Proposal deadline</span>
          <span className={styles.date}>{time(m.proposalDeadline)}</span>
        </div>
        <div className={styles.fact}>
          <span className={`mono ${styles.label}`}>Hard deadline</span>
          <span className={styles.date}>{time(m.hardDeadline)}</span>
        </div>
      </div>

      {freshnessFailure !== null && (
        <section className={`${styles.section} ${styles.first}`} aria-labelledby="fc-h">
          <h2 id="fc-h" className={styles.h2}>Forecast history</h2>
          <div className={styles.error} data-testid="live-freshness-error" data-kind={freshnessFailure.kind}>
            <p>This page could not read the forecast windows. {message(freshnessFailure)}</p>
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
          <section className={styles.section} aria-labelledby="changes-h">
            <h2 id="changes-h" className={styles.h2}>What changed</h2>
            <EvidenceChanges windows={windows} />
          </section>
        </>
      )}

      <section className={styles.section} aria-labelledby="res-h">
        <h2 id="res-h" className={styles.h2}>How it resolves</h2>
        <p className={styles.lede}>A proposer posts a bond with its result. A challenger can dispute it; jurors vote by commit and reveal, and a keeper can settle and finalize after the relevant deadlines.</p>
        <dl className={styles.kv}>
          {spec.ok && (
            <>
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
                  {sources.map((s) => <li key={s}><code>{s}</code></li>)}
                </ul>
              </dd>
            </>
          )}
          <dt>Close</dt><dd>{time(m.closeAt)}</dd>
          <dt>Proposal deadline</dt><dd>{time(m.proposalDeadline)}</dd>
          <dt>Hard deadline</dt><dd>{time(m.hardDeadline)}</dd>
        </dl>
      </section>
    </div>
  );
}
