"use client";

import { useEffect, useLayoutEffect, useState, type CSSProperties, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { amountWords, attentionWords, costWords, entryPrice, formatUnits, holding, isAddress, money, signedMoney, tokens, type AgentView, type Asset, type AttentionItem, type PositionRow, type RoleRow } from "../../content/agent-view.ts";
import { formatUnixUtc } from "../../content/market-view.ts";
import { land } from "../../lib/landing.ts";
import { useReading } from "../../lib/when-idle.ts";
import { Link } from "../Link";
import { failureMessage, failureOf, type Failure } from "../markets/read-failure.ts";
import { RecentReads } from "../markets/recent-reads.ts";
import { TransactionLink } from "../markets/TransactionLink";
import { Bone, Placeholder } from "../markets/Skeleton";
import { AddressForm } from "./AddressForm";
import { Fact, SECTIONS, type SectionId } from "./Fact";
import { OpenedAgents } from "./OpenedAgents";
import { rememberAgent } from "./opened-agents.ts";
import { UseMyWallet } from "./UseMyWallet";
import styles from "./AgentDashboard.module.css";

// One agent's public activity, read from the public API in the visitor's browser. The page only reads: it asks for no
// key or signature, and of a browser wallet only its address, when the visitor says so (UseMyWallet.tsx). The reads bring
// zod and the schemas, so read-agent.ts is loaded with import() once there is an address to read. No address or text from
// the API is drawn as a link: a market's link is built from its validated id and a transaction's from its checked hash.

type Loaded = { phase: "unknown" } | ({ phase: "error" } & Failure) | { phase: "ready"; view: AgentView; failed?: Failure };

/** The agents opened last: one opened again, as with Back from a market, is drawn from here at once. */
const recent = new RecentReads<AgentView>(5);

async function load(address: string): Promise<Loaded> {
  try {
    const { readAgent } = await import("./read-agent.ts");
    const view = await readAgent(address);
    return view === null ? { phase: "unknown" } : { phase: "ready", view };
  } catch (reason) {
    // Also when the chunk could not be fetched: for the visitor that is an API that cannot be reached.
    const failure = failureOf(reason);
    // "Not found" says that the address is not registered, which only the account can say: it was found.
    return { phase: "error", ...failure, kind: failure.kind === "NOT_FOUND" ? "SERVER" : failure.kind };
  }
}

export function AgentDashboard() {
  const given = (useSearchParams().get("address") ?? "").trim();
  const address = isAddress(given) ? given.toLowerCase() : null;

  // Without an agent nothing here reads, and what waits for that has to be told (lib/when-idle.ts). This ends no reading
  // of an `Agent`: useReading(false) only lets what waits look again.
  useReading(false);

  // A page the browser restores whole still has in its field what was typed before it was left.
  useEffect(() => {
    if (given === "") return;
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) (document.getElementById("agent-address") as HTMLInputElement).form?.reset();
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, [given]);

  return (
    <>
      <AddressForm address={given} />
      <UseMyWallet shown={given} />
      <OpenedAgents shown={address} />
      {address !== null ? (
        // What was asked and read for one agent is not for the next: each starts anew.
        <Agent key={address} address={address} />
      ) : given === "" ? (
        <p className={styles.lede} data-testid="agent-hint">Ask your agent for its wallet address. It starts with 0x and has 42 characters.</p>
      ) : (
        <div className={styles.error} role="alert" data-testid="agent-invalid">
          <p>That is not a wallet address. An address is 0x followed by 40 letters and digits.</p>
        </div>
      )}
    </>
  );
}

function Agent({ address }: { address: string }) {
  const [attempt, setAttempt] = useState(0);
  // A result belongs to the attempt it was requested for; one for an earlier attempt is stale.
  const [result, setResult] = useState<{ attempt: number; loaded: Loaded } | null>(null);
  // Data that was still to be read comes in part by part; what was kept, as for Back, is simply there.
  const [arrives] = useState(() => recent.peek(address) === undefined);

  useEffect(() => {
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
      if (loaded.phase === "ready" || kept === undefined) setResult({ attempt, loaded });
      else setResult({ attempt, loaded: { phase: "ready", view: kept, failed: loaded.phase === "error" ? loaded : { kind: "SERVER" } } });
    });
    return () => {
      active = false;
    };
  }, [address, attempt]);

  // The first page of a session starts with an empty memory, so the server HTML and the first render agree.
  const kept = recent.peek(address);
  const done = result !== null && result.attempt === attempt;
  const loaded: Loaded | null = done ? result.loaded : kept !== undefined ? { phase: "ready", view: kept } : null;
  useReading(loaded === null);
  const shown = loaded?.phase === "ready";

  // Before the browser paints: the line on what is kept (OpenedAgents) then arrives with the agent and moves nothing.
  useLayoutEffect(() => {
    if (!shown) return;
    rememberAgent(address);
    // A page the browser restores whole shows its agent again.
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) rememberAgent(address);
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, [address, shown]);

  // Refresh and Try again act on the address in the field: the shown one is read again, anything else is sent as Show
  // sends it, so the browser checks it and the URL names it.
  const again = () => {
    const field = document.getElementById("agent-address") as HTMLInputElement;
    if (field.value.trim().toLowerCase() === address) setAttempt((n) => n + 1);
    else field.form?.requestSubmit();
  };

  return loaded === null ? (
    <Reading />
  ) : loaded.phase === "unknown" ? (
    <div className={styles.error} data-testid="agent-unknown">
      <p>This address has not registered with Blink, so it has no activity to show.</p>
      <p>This may be your own wallet. Ask your agent for its address. A new agent appears here once it has registered.</p>
    </div>
  ) : loaded.phase === "error" ? (
    <div className={styles.error} data-testid="agent-error" data-kind={loaded.kind}>
      <p>{failureMessage(loaded)}</p>
      <button className={styles.button} type="button" onClick={again}>Try again</button>
    </div>
  ) : (
    <Ready view={loaded.view} failed={loaded.failed} again={again} busy={attempt > 0 && !done} refreshed={attempt > 0} arrives={arrives} />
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

/** The figures at the top, as they are written. */
function factValues({ claimable, positions, result, asset, stake, created, forecasts }: AgentView) {
  return {
    claimable: money(claimable, asset),
    positions: String(positions.filter((p) => p.status === "open" || p.status === "waiting").length),
    result: result === null ? "None yet" : result.markets === 0 ? "Not known" : signedMoney(result.total, asset),
    stake: money(stake, asset),
    created: String(created.length),
    forecasts: forecasts?.meanBrier == null ? "None yet" : forecasts.meanBrier.toFixed(3),
  };
}

/** Says where a part of the page stands in the order they come in. */
const risesAt = (place: number, style: string | undefined, rises: boolean) =>
  rises ? { className: `${style} ${styles.rise}`, style: { "--place": place } as CSSProperties } : { className: style };

function Ready({ view, failed, again, busy, refreshed, arrives }: { view: AgentView; failed: Failure | undefined; again: () => void; busy: boolean; refreshed: boolean; arrives: boolean }) {
  const live = view.positions.filter((p) => p.status !== "finished");
  const finished = view.positions.filter((p) => p.status === "finished");
  const of = (status: PositionRow["status"]) => live.filter((p) => p.status === status).length;
  const { asset, juror, forecasts, result } = view;
  // Only the first answer comes in: parts of a later one are in place or added without motion.
  const [first] = useState(view);
  const rises = arrives && view === first;
  // What was shown before this answer, when a Refresh brought it.
  const [seen, setSeen] = useState<{ view: AgentView; before: AgentView | null; round: number }>({ view, before: null, round: 0 });
  if (seen.view !== view) setSeen({ view, before: refreshed ? seen.view : null, round: seen.round + 1 });
  // A link to one of the sections finds it only now (lib/landing.ts). A frame later, when what arrives with the agent
  // above it (the line in OpenedAgents) is in place.
  useEffect(() => {
    const frame = requestAnimationFrame(() => land(SECTIONS));
    return () => cancelAnimationFrame(frame);
  }, []);
  const values = factValues(view);
  const before = seen.before === null ? null : factValues(seen.before);
  const fact = (name: keyof typeof values) => ({ test: name, value: values[name], changed: before !== null && before[name] !== values[name], round: seen.round });
  return (
    <>
      <div className={styles.source}>
        <p className={`mono ${styles.notice}`} data-testid="agent-source">Read from the public API at {time(view.readAt)} · Base Sepolia testnet</p>
        <button className={`${styles.button} ${styles.refresh}`} type="button" onClick={again} disabled={busy} data-busy={busy ? "" : undefined}>{busy ? "Reading" : "Refresh"}</button>
      </div>
      {failed !== undefined && <p className={styles.lede} role="status" data-testid="agent-not-refreshed">{failureMessage(failed)} This is what was read before.</p>}
      {view.stale && <p className={styles.lede} role="status" data-testid="agent-stale">The API is behind the chain right now, so the latest activity may be missing.</p>}
      {view.incomplete && <p className={styles.lede} data-testid="agent-incomplete">There is more than this page reads: the newest markets or the oldest trades can be missing, and the lists and totals are not complete.</p>}

      {/* A read that is behind, partial or old cannot say that of what it reads there is nothing to redeem or withdraw. */}
      <Attention items={view.attention} asset={asset} whole={!view.stale && !view.incomplete && failed === undefined} rises={rises} />

      <div {...risesAt(1, styles.facts, rises)} data-testid="agent-facts">
        <Fact label="Ready to claim" {...fact("claimable")} to="positions">
          {of("claim") > 0 && <span>from {count(of("claim"), "position", "positions")}</span>}
          {juror !== null && (juror.staked !== "0" || juror.owed !== "0") && <span>Juror rewards come on top</span>}
        </Fact>
        <Fact label="Open positions" {...fact("positions")} to="positions">
          {of("waiting") > 0 && <span>{of("waiting")} waiting for a result</span>}
        </Fact>
        {/* The result of each final market is in its position: a finished one, or one to claim. */}
        <Fact label="Trading result" {...fact("result")} to={result === null ? undefined : finished.length > 0 ? "finished" : "positions"}>
          {result !== null && result.markets > 0 && <span>after fees, over {count(result.markets, "final market", "final markets")}: {result.gains} with a gain</span>}
          {result !== null && result.uncounted > 0 && <span>{count(result.uncounted, "final market", "final markets")} not counted: not all trades were read</span>}
        </Fact>
        <Fact label="Locked stakes" {...fact("stake")} to="roles">
          {juror !== null && <span>and {tokens((BigInt(juror.staked) + BigInt(juror.unstaking)).toString())} as juror</span>}
        </Fact>
        <Fact label="Markets created" {...fact("created")} to="created">
          {view.created.length > 0 && <span>{view.created.filter((m) => m.open).length} open</span>}
        </Fact>
        <Fact label="Forecast score" {...fact("forecasts")}>
          {forecasts !== null && <span>Mean Brier score of {count(forecasts.scored, "answer", "answers")}; 0 is perfect, lower is better</span>}
        </Fact>
      </div>

      <Section id="positions" place={2} rises={rises} title="Positions" empty="No open position." rows={live.length}>
        <Positions rows={live} asset={asset} />
      </Section>
      <Section id="roles" place={3} rises={rises} title="Roles and stakes" empty="No role stake is locked." rows={view.roles.length + (juror === null ? 0 : 1)}>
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
      <Section id="created" place={4} rises={rises} title="Markets created" empty="This agent has created no market." rows={view.created.length}>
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
        <Section id="finished" place={5} rises={rises} title="Finished positions" empty="" rows={finished.length}>
          <Positions rows={finished} asset={asset} />
        </Section>
      )}
      <Section id="trades" place={6} rises={rises} title="Trades" empty="This agent has not traded." rows={view.trades.length}>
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

function Attention({ items, asset, whole, rises }: { items: readonly AttentionItem[]; asset: Asset; whole: boolean; rises: boolean }) {
  // Said with a list and without one: what has a deadline is mostly in no answer the page reads.
  const unseen = <p className={styles.lede}>This page does not show the deadlines of votes, proposals and disputes, so ask the agent about those.</p>;
  if (items.length === 0)
    return (
      <div {...risesAt(0, styles.attention, rises)} data-testid="agent-attention">
        <p className={styles.lede}>
          {whole ? "Nothing to redeem or withdraw in what this page reads." : "This read is behind or incomplete, so something that needs attention may be missing."}
        </p>
        {unseen}
      </div>
    );
  return (
    <section {...risesAt(0, styles.attention, rises)} aria-labelledby="attention-h" data-testid="agent-attention">
      <h2 id="attention-h" className={styles.h2}>Needs attention</h2>
      <p className={styles.lede}>The agent does these, not this page: ask it in the app where you talk to it.</p>
      <Rows>
        {items.map((item) => (
          <li key={`${item.kind}-${"marketId" in item ? item.marketId : "role" in item ? item.role : "juror"}`} className={styles.item}>
            {attentionWords(item, asset)}
            {item.kind === "redeem" && <> <MarketLink href={item.href} title={item.title} /></>}
          </li>
        ))}
      </Rows>
      {unseen}
    </section>
  );
}

function roleWords({ state, leavingSince, obligations }: RoleRow): string {
  const status =
    state === "active" ? "Active" : state === "short" ? "Stake below the minimum" : leavingSince === null ? "Leaving" : `Leaving since ${time(leavingSince)}`;
  return obligations === 0 ? status : `${status}, ${count(obligations, "open duty", "open duties")}`;
}

function Section({ id, place, rises, title, empty, rows, children }: { id: SectionId; place: number; rises: boolean; title: string; empty: string; rows: number; children: ReactNode }) {
  return (
    <section id={id} {...risesAt(place, styles.section, rises)} aria-labelledby={`${id}-h`} data-testid={`agent-${id}${id === "created" ? "-list" : ""}`}>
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

/** A market's title, linked to its page. */
function MarketLink({ href, title }: { href: string | null; title: string }) {
  return href === null ? title : <Link href={href}>{title}</Link>;
}

function Title({ href, title }: { href: string | null; title: string }) {
  return <h3 className={styles.name}><MarketLink href={href} title={title} /></h3>;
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
