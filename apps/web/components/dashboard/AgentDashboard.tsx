"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { amountWords, costWords, entryPrice, formatUnits, holding, isAddress, money, signedMoney, tokens, type AgentView, type Asset, type PositionRow, type RoleRow } from "../../content/agent-view.ts";
import { formatUnixUtc } from "../../content/market-view.ts";
import { useReading } from "../../lib/when-idle.ts";
import { Link } from "../Link";
import { failureMessage, failureOf, type Failure } from "../markets/read-failure.ts";
import { RecentReads } from "../markets/recent-reads.ts";
import { TransactionLink } from "../markets/TransactionLink";
import { Bone, Placeholder } from "../markets/Skeleton";
import { AddressForm } from "./AddressForm";
import styles from "./AgentDashboard.module.css";

// One agent's public activity, read from the public API in the visitor's browser. The page only reads: it asks for no
// wallet, key or signature. The reader and the mapper bring zod and the schemas, so they are loaded with import() once
// there is an address to read. No address or text from the API is drawn as a link: a market's link is built from its
// validated id and a transaction's from its checked hash.

type Loaded = { phase: "unknown" } | ({ phase: "error" } & Failure) | { phase: "ready"; view: AgentView; failed?: Failure };

/** The agents opened last: one opened again, as with Back from a market, is drawn from here at once. */
const recent = new RecentReads<AgentView>(5);

async function load(address: string): Promise<Loaded> {
  try {
    const [reader, { toAgentView }] = await Promise.all([import("../../lib/api/reader.ts"), import("../../lib/api/to-agent.ts")]);
    const readAt = Math.floor(Date.now() / 1000);
    const held = reader.listPositions(address);
    const [account, asset, positions, fills, markets, forecaster] = await Promise.allSettled([
      reader.getAccount(address),
      reader.getAsset(),
      held,
      // Only once the positions are read: the index can move on between two answers, and a redeemed position no longer
      // says which trades belong to it. A list of fills older than the positions would then give a wrong result.
      held.then(() => reader.listFills(address)),
      reader.listEveryMarket(),
      reader.getForecaster(address),
    ]);
    if (account.status === "rejected") {
      const failure = failureOf(account.reason);
      return failure.kind === "NOT_FOUND" ? { phase: "unknown" } : { phase: "error", ...failure };
    }
    // A part that is missing would read as "none", so nothing is shown unless all of it was read.
    for (const part of [asset, positions, fills, markets, forecaster]) if (part.status === "rejected") throw part.reason;
    const done = <T,>(part: PromiseSettledResult<T>) => (part as PromiseFulfilledResult<T>).value;
    return { phase: "ready", view: toAgentView({ asset: done(asset), account: account.value, positions: done(positions), fills: done(fills), markets: done(markets), forecaster: done(forecaster) }, readAt) };
  } catch (reason) {
    // Also when the chunk could not be fetched: for the visitor that is an API that cannot be reached.
    const failure = failureOf(reason);
    // "Not found" is about the account alone, which was found.
    return { phase: "error", ...failure, kind: failure.kind === "NOT_FOUND" ? "SERVER" : failure.kind };
  }
}

export function AgentDashboard() {
  const given = (useSearchParams().get("address") ?? "").trim();
  const address = isAddress(given) ? given.toLowerCase() : null;
  const [attempt, setAttempt] = useState(0);
  // A result belongs to the address and the attempt it was requested for; one for another pair is stale.
  const [result, setResult] = useState<{ key: string; loaded: Loaded } | null>(null);
  const key = `${address}#${attempt}`;

  useEffect(() => {
    if (address === null) return;
    // The first read of a visit is skipped while the kept one is fresh; Refresh always reads.
    if (attempt === 0 && recent.peek(address) !== undefined && !recent.isOld(address)) return;
    // The reader takes no signal: an answer that arrives after the page was left is dropped here.
    let active = true;
    const readAt = Date.now();
    void load(address).then((loaded) => {
      if (loaded.phase === "ready") recent.keep(address, loaded.view, readAt);
      if (!active) return;
      // What the visitor has stays when it could not be read again, and the page says so. It is looked up now: a read that a
      // Refresh overtook may have kept a newer one. Nobody can unregister, so "unknown" for a known agent is a failure too.
      const kept = recent.peek(address);
      if (loaded.phase === "ready" || kept === undefined) setResult({ key, loaded });
      else setResult({ key, loaded: { phase: "ready", view: kept, failed: loaded.phase === "error" ? loaded : { kind: "SERVER" } } });
    });
    return () => {
      active = false;
    };
  }, [address, attempt, key]);

  // The first page of a session starts with an empty memory, so the server HTML and the first render agree.
  const kept = address === null ? undefined : recent.peek(address);
  const done = result !== null && result.key === key;
  const loaded: Loaded | null = done ? result.loaded : kept !== undefined ? { phase: "ready", view: kept } : null;
  useReading(address !== null && loaded === null);
  // Refresh and Try again act on the address in the field: the shown one is read again, anything else is sent as Show
  // sends it, so the browser checks it and the URL names it.
  const again = () => {
    const field = document.getElementById("agent-address") as HTMLInputElement;
    if (field.value.trim().toLowerCase() === address) setAttempt((n) => n + 1);
    else field.form?.requestSubmit();
  };

  return (
    <>
      <AddressForm address={given} />
      {address === null ? (
        given === "" ? (
          <p className={styles.lede} data-testid="agent-hint">Ask your agent for its wallet address. It starts with 0x and has 42 characters.</p>
        ) : (
          <div className={styles.error} role="alert" data-testid="agent-invalid">
            <p>That is not a wallet address. An address is 0x followed by 40 letters and digits.</p>
          </div>
        )
      ) : loaded === null ? (
        <Reading />
      ) : loaded.phase === "unknown" ? (
        <div className={styles.error} data-testid="agent-unknown">
          <p>This address has not registered with Blink, so it has no activity to show.</p>
          <p>Check that it is the agent&apos;s own wallet. A new agent appears here once it has registered.</p>
        </div>
      ) : loaded.phase === "error" ? (
        <div className={styles.error} data-testid="agent-error" data-kind={loaded.kind}>
          <p>{failureMessage(loaded)}</p>
          <button className={styles.button} type="button" onClick={again}>Try again</button>
        </div>
      ) : (
        <Ready view={loaded.view} failed={loaded.failed} again={again} busy={attempt > 0 && !done} />
      )}
    </>
  );
}

function Reading() {
  return (
    <>
      <p className={styles.lede} role="status">Reading the agent&apos;s activity from the public API.</p>
      <Placeholder>
        <div className={styles.bones}>
          <Bone height={120} />
          <Bone width={240} height={32} />
          <Bone height={240} />
        </div>
      </Placeholder>
    </>
  );
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const time = (seconds: number) => formatUnixUtc(seconds) ?? "Not available";

function Ready({ view, failed, again, busy }: { view: AgentView; failed: Failure | undefined; again: () => void; busy: boolean }) {
  const live = view.positions.filter((p) => p.status !== "finished");
  const finished = view.positions.filter((p) => p.status === "finished");
  const of = (status: PositionRow["status"]) => live.filter((p) => p.status === status).length;
  const { asset, juror, forecasts, result } = view;
  return (
    <>
      <div className={styles.source}>
        <p className={`mono ${styles.notice}`} data-testid="agent-source">Read from the public API at {time(view.readAt)} · Base Sepolia testnet</p>
        <button className={styles.button} type="button" onClick={again} disabled={busy}>{busy ? "Reading" : "Refresh"}</button>
      </div>
      {failed !== undefined && <p className={styles.lede} role="status" data-testid="agent-not-refreshed">{failureMessage(failed)} This is what was read before.</p>}
      {view.stale && <p className={styles.lede} role="status" data-testid="agent-stale">The API is behind the chain right now, so the latest activity may be missing.</p>}
      {view.incomplete && <p className={styles.lede} data-testid="agent-incomplete">There is more than this page reads: the newest markets or the oldest trades can be missing, and the lists and totals are not complete.</p>}

      <div className={styles.facts} data-testid="agent-facts">
        <Fact label="Ready to claim" value={money(view.claimable, asset)} test="claimable">
          {of("claim") > 0 && <span>from {count(of("claim"), "position", "positions")}</span>}
          {juror !== null && (juror.staked !== "0" || juror.owed !== "0") && <span>Juror rewards come on top</span>}
        </Fact>
        <Fact label="Open positions" value={String(of("open") + of("waiting"))} test="positions">
          {of("waiting") > 0 && <span>{of("waiting")} waiting for a result</span>}
        </Fact>
        <Fact label="Trading result" value={result === null ? "None yet" : result.markets === 0 ? "Not known" : signedMoney(result.total, asset)} test="result">
          {result !== null && result.markets > 0 && <span>after fees, over {count(result.markets, "final market", "final markets")}: {result.gains} with a gain</span>}
          {result !== null && result.uncounted > 0 && <span>{count(result.uncounted, "final market", "final markets")} not counted: not all trades were read</span>}
        </Fact>
        <Fact label="Locked stakes" value={money(view.stake, asset)} test="stake">
          {juror !== null && <span>and {tokens((BigInt(juror.staked) + BigInt(juror.unstaking)).toString())} as juror</span>}
        </Fact>
        <Fact label="Markets created" value={String(view.created.length)} test="created">
          {view.created.length > 0 && <span>{view.created.filter((m) => m.open).length} open</span>}
        </Fact>
        <Fact label="Forecast score" value={forecasts?.meanBrier == null ? "None yet" : forecasts.meanBrier.toFixed(3)} test="forecasts">
          {forecasts !== null && <span>Mean Brier score of {count(forecasts.scored, "answer", "answers")}; 0 is perfect, lower is better</span>}
        </Fact>
      </div>

      <Section id="positions" title="Positions" empty="No open position." rows={live.length}>
        {of("claim") > 0 && <p className={styles.lede}>A payout goes only to the agent&apos;s own wallet. Tell the agent to redeem it.</p>}
        <Positions rows={live} asset={asset} />
      </Section>
      <Section id="roles" title="Roles and stakes" empty="No role stake is locked." rows={view.roles.length + (juror === null ? 0 : 1)}>
        <ul className={styles.list}>
          {view.roles.map((r) => (
            <li key={r.role} className={styles.row} data-testid="agent-role">
              <h3 className={styles.name}>{r.role}</h3>
              <Cell label="Stake">{money(r.stake, asset)}</Cell>
              <Cell label="Status">{roleWords(r)}</Cell>
              <Cell label="Credit">{String(r.credit)}</Cell>
            </li>
          ))}
          {juror !== null && (
            <li className={styles.row} data-testid="agent-role">
              <h3 className={styles.name}>Juror</h3>
              <Cell label="Stake">{tokens(juror.staked)}</Cell>
              <Cell label="Status">
                {count(juror.openVotes, "open vote", "open votes")}
                {juror.unstaking !== "0" && `, ${tokens(juror.unstaking)} leaving: the wait ${juror.unstakeReadyAt <= view.readAt ? "ended" : "ends"} ${time(juror.unstakeReadyAt)}${juror.openVotes > 0 ? ", and the open votes must be settled too" : ""}`}
              </Cell>
              {/* The API counts rewards up to the juror's last stake change or claim, so this is never what a claim would pay. */}
              <Cell label="Rewards">At least {money(juror.owed, asset)}. More builds up while tokens are staked: ask the agent for the exact amount.</Cell>
            </li>
          )}
        </ul>
      </Section>
      <Section id="created" title="Markets created" empty="This agent has created no market." rows={view.created.length}>
        <Rows>
          {view.created.map((m) => (
            <li key={m.marketId} className={styles.row} data-testid="agent-created">
              <Title href={m.href} title={m.title} />
              <Cell label="State">{m.state}</Cell>
              <Cell label="Closes">{time(m.closeAt)}</Cell>
              <Cell label="Traded">{formatUnits(m.traded, 0)} of {formatUnits(m.cap, 0)} sets</Cell>
            </li>
          ))}
        </Rows>
      </Section>
      {finished.length > 0 && (
        <Section id="finished" title="Finished positions" empty="" rows={finished.length}>
          <Positions rows={finished} asset={asset} />
        </Section>
      )}
      <Section id="trades" title="Trades" empty="This agent has not traded." rows={view.trades.length}>
        <Rows>
          {view.trades.map((t) => (
            <li key={t.digest} className={styles.row} data-testid="agent-trade">
              <Title href={t.href} title={t.title} />
              <Cell label="Bought">{formatUnits(t.quantity, 0)} {t.side} at {money(t.price, asset)}</Cell>
              <Cell label={`Paid as ${t.role.toLowerCase()}`}>{costWords(t.cost, t.fee, asset)}</Cell>
              <Cell label="Time">{time(t.at)}<br /><TransactionLink hash={t.txHash} /></Cell>
            </li>
          ))}
        </Rows>
      </Section>
    </>
  );
}

function roleWords({ state, leavingSince, obligations }: RoleRow): string {
  const status =
    state === "active" ? "Active" : state === "short" ? "Stake below the minimum" : leavingSince === null ? "Leaving" : `Leaving since ${time(leavingSince)}`;
  return obligations === 0 ? status : `${status}, ${count(obligations, "open duty", "open duties")}`;
}

function Fact({ label, value, test, children }: { label: string; value: string; test: string; children: ReactNode }) {
  return (
    <div className={styles.fact} data-testid={`agent-fact-${test}`}>
      <span className={`mono ${styles.label}`}>{label}</span>
      <span className={styles.val}>{value}</span>
      {children}
    </div>
  );
}

function Section({ id, title, empty, rows, children }: { id: string; title: string; empty: string; rows: number; children: ReactNode }) {
  return (
    <section className={styles.section} aria-labelledby={`${id}-h`} data-testid={`agent-${id}${id === "created" ? "-list" : ""}`}>
      <h2 id={`${id}-h`} className={styles.h2}>{title}</h2>
      {rows === 0 ? <p className={styles.lede}>{empty}</p> : children}
    </section>
  );
}

/** The rows of a list shown at once; the rest open below them. */
const SHOWN = 8;

function Rows({ children }: { children: readonly ReactNode[] }) {
  const rest = children.slice(SHOWN);
  return (
    <>
      <ul className={styles.list}>{children.slice(0, SHOWN)}</ul>
      {rest.length > 0 && (
        <details className={styles.more}>
          <summary>{rest.length} more</summary>
          <ul className={styles.list}>{rest}</ul>
        </details>
      )}
    </>
  );
}

function Title({ href, title }: { href: string | null; title: string }) {
  return <h3 className={styles.name}>{href === null ? title : <Link href={href}>{title}</Link>}</h3>;
}

function Cell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p className={styles.cell}>
      <span className={`mono ${styles.label}`}>{label}</span> <span>{children}</span>
    </p>
  );
}

function Positions({ rows, asset }: { rows: readonly PositionRow[]; asset: Asset }) {
  return (
    <Rows>
      {rows.map((p) => (
        <li key={p.marketId} className={`${styles.row} ${styles.position}`} data-testid="agent-position" data-status={p.status}>
          <Title href={p.href} title={p.title} />
          <Cell label="Holds">{holding(p)}</Cell>
          <Cell label="Entry price">
            {p.entry === null ? "Not known: its trades were not all read" : <>{entryPrice(p.entry, asset)}<br />Paid {costWords(p.entry.cost, p.entry.fees, asset)}</>}
          </Cell>
          <Cell label="Market">
            {p.state}
            {p.status === "open" && p.closeAt !== null && `, closes ${time(p.closeAt)}`}
          </Cell>
          <Cell label="Payout">
            {amountWords(p, asset)}
            {p.result !== null && <><br />Result {signedMoney(p.result, asset)} after fees</>}
          </Cell>
        </li>
      ))}
    </Rows>
  );
}
