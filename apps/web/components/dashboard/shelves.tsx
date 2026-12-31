import type { ReactNode } from "react";
import { amountWords, closeWords, costWords, entryPrice, entryWords, formatUnits, holding, jurorWords, money, priceWords, rewardsWords, roleWords, signedMoney, tokens, type AgentView, type PositionRow, type RoleRow, type TradeRow, type CreatedRow } from "../../content/agent-view.ts";
import { TransactionLink } from "../markets/TransactionLink";
import { TABS, type TabId } from "./figures.ts";
import { Balance, Bar, Row, Said, Side, When } from "./Row";
import styles from "./Records.module.css";

// What each tab of the dashboard lists: its rows, the ways to order them and how one is drawn.

/** A way to order the rows; null keeps the order they were read in (lib/api/to-agent.ts). */
export type Sort<T> = { label: string; by: ((a: T, b: T) => number) | null };

export type Shelf = {
  id: TabId;
  label: string;
  /** What the search looks through. */
  what: "markets" | "roles";
  testid: string;
  count: number;
  sorts: string[];
  /** The rows whose title holds `search`, in the order of the sort at `place`. */
  rows: (search: string, place: number) => ReactNode[];
};

function shelf<T>(of: { id: TabId; label: string; what: Shelf["what"]; testid: string; items: readonly T[]; title: (item: T) => string; sorts: Sort<T>[]; row: (item: T, place: number) => ReactNode }): Shelf {
  const { id, label, what, testid, items, title, sorts, row } = of;
  return {
    id,
    label,
    what,
    testid,
    count: items.length,
    sorts: sorts.map((sort) => sort.label),
    rows: (search, place) => {
      const wanted = search.toLowerCase();
      const found = items.filter((item) => title(item).toLowerCase().includes(wanted));
      const by = sorts[place]?.by;
      return (by == null ? found : [...found].sort(by)).map(row);
    },
  };
}

/** Largest first; what has no amount comes last. */
const largest = <T,>(amount: (item: T) => bigint | null) => (a: T, b: T) => {
  const [x, y] = [amount(a), amount(b)];
  if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
  return x < y ? 1 : x > y ? -1 : 0;
};
const paid = ({ entry }: PositionRow) => (entry === null ? null : BigInt(entry.cost) + BigInt(entry.fees));
const resultOf = ({ result }: PositionRow) => (result === null ? null : BigInt(result));

const NOT_READ = "Entry price not known: its trades were not all read";

/** The sides a position holds; a redeemed one holds none. */
function Sides({ yes, no }: PositionRow) {
  if (yes === "0" && no === "0") return <span className={styles.chip}>{holding({ yes, no })}</span>;
  return (
    <>
      {yes !== "0" && <Side side="YES" shares={formatUnits(yes, 0)} />}
      {no !== "0" && <Side side="NO" shares={formatUnits(no, 0)} />}
    </>
  );
}

function position(view: AgentView) {
  const { asset, readAt } = view;
  const unit = 10n ** BigInt(asset.decimals);
  return (p: PositionRow, place: number) => {
    const cost = paid(p);
    // The most it can pay: a winning share pays one token, and an INVALID market can give back more than that.
    const shares = BigInt(p.yes) > BigInt(p.no) ? BigInt(p.yes) : BigInt(p.no);
    const most = BigInt(p.amount) > shares * unit ? BigInt(p.amount) : shares * unit;
    return (
      <Row
        key={p.marketId}
        testid="agent-position"
        status={p.status}
        place={place}
        title={p.title}
        href={p.href}
        meta={
          <>
            <Sides {...p} />
            <span>{p.state}</span>
            {p.status === "open" && p.closeAt !== null && <When at={p.closeAt} words={closeWords(p.closeAt, readAt)} verb="closes" />}
            {p.result !== null && <span>Result {signedMoney(p.result, asset)} after fees</span>}
          </>
        }
        middle={
          <>
            <span className={styles.terms} data-testid="agent-terms">
              {p.entry === null ? <span>{NOT_READ}</span> : <Said seen={`Entry ${entryWords(p.entry, asset)}`} said={`Entry ${entryPrice(p.entry, asset)}`} />}{" "}
              <span>{amountWords(p, asset)}</span>
            </span>
            {cost !== null && <Bar part={cost} whole={most} />}
          </>
        }
        figure={p.entry === null || cost === null ? null : money(cost.toString(), asset)}
        note={p.entry === null ? null : p.entry.fees === "0" ? "paid" : `paid ${costWords(p.entry.cost, p.entry.fees, asset)}`}
      />
    );
  };
}

function finished(view: AgentView, rows: readonly PositionRow[]) {
  const { asset } = view;
  // One scale for the whole list, whatever the search leaves of it.
  const most = rows.reduce((top, p) => {
    const result = BigInt(p.result ?? "0");
    const size = result < 0n ? -result : result;
    return size > top ? size : top;
  }, 0n);
  return (p: PositionRow, place: number) => (
    <Row
      key={p.marketId}
      testid="agent-position"
      status={p.status}
      place={place}
      title={p.title}
      href={p.href}
      meta={
        <>
          <Sides {...p} />
          <span>{p.state}</span>
          {p.closeAt !== null && <When at={p.closeAt} verb="closed" />}
          {p.entry !== null && <Said seen={`entry ${entryWords(p.entry, asset)}`} said={`entry ${entryPrice(p.entry, asset)}`} />}
        </>
      }
      middle={p.result === null ? <span>{NOT_READ}</span> : <Balance result={BigInt(p.result)} most={most} />}
      figure={p.result === null ? "Not known" : signedMoney(p.result, asset)}
      note={p.entry === null ? amountWords(p, asset) : `paid ${costWords(p.entry.cost, p.entry.fees, asset)}, got ${money(p.amount, asset)}`}
    />
  );
}

function trade({ asset }: AgentView) {
  const unit = 10n ** BigInt(asset.decimals);
  return (t: TradeRow, place: number) => (
    <Row
      key={t.digest}
      testid="agent-trade"
      place={place}
      title={t.title}
      href={t.href}
      meta={
        <>
          <Side side={t.side} shares={formatUnits(t.quantity, 0)} />
          <span>as {t.role.toLowerCase()}</span>
          <When at={t.at} />
        </>
      }
      middle={
        <>
          <span className={styles.terms} data-testid="agent-terms">
            <Said seen={`Price ${priceWords(t.price, asset)}`} said={`Price ${money(t.price, asset)}`} />
          </span>
          <Bar part={BigInt(t.price)} whole={unit} />
        </>
      }
      figure={money(t.cost, asset)}
      note={
        <>
          {t.fee !== "0" && <>+ {money(t.fee, asset)} fee </>}
          <TransactionLink hash={t.txHash} />
        </>
      }
    />
  );
}

function created({ readAt }: AgentView) {
  return (m: CreatedRow, place: number) => (
    <Row
      key={m.marketId}
      testid="agent-created"
      place={place}
      title={m.title}
      href={m.href}
      meta={
        <>
          <span className={styles.chip}>{m.state}</span>
          <When at={m.closeAt} words={closeWords(m.closeAt, readAt)} verb={m.closeAt > readAt ? "closes" : "closed"} />
        </>
      }
      middle={
        <>
          <span className={styles.terms} data-testid="agent-terms">
            <span>Traded</span>{" "}
            <span>{formatUnits(m.traded, 0)} of {formatUnits(m.cap, 0)} sets</span>
          </span>
          <Bar part={BigInt(m.traded)} whole={BigInt(m.cap)} />
        </>
      }
    />
  );
}

/** A role staked in the collateral, or the juror's, whose stake may be another token. */
type Held = { role: RoleRow } | { juror: NonNullable<AgentView["juror"]> };
const roleName = (held: Held) => ("role" in held ? held.role.role : "Juror");

function role(view: AgentView) {
  const { asset, jurorAsset } = view;
  const all = BigInt(view.stake);
  return (held: Held, place: number) => {
    if ("juror" in held) {
      const { juror } = held;
      return (
        <Row
          key="juror"
          testid="agent-role"
          place={place}
          title="Juror"
          href={null}
          meta={<span>{jurorWords({ juror, jurorAsset, readAt: view.readAt })}</span>}
          middle={<span>Rewards: {rewardsWords(juror.owed, asset)}</span>}
          figure={tokens(juror.staked, jurorAsset)}
          note="stake"
        />
      );
    }
    const r = held.role;
    const stake = BigInt(r.stake);
    return (
      <Row
        key={r.role}
        testid="agent-role"
        place={place}
        title={r.role}
        href={null}
        meta={
          <>
            <span className={styles.chip}>{roleWords(r)}</span>
            <span>Credit {r.credit}</span>
          </>
        }
        middle={
          all > 0n && (
            <>
              <span className={styles.terms}>
                <span>Share of stakes</span>{" "}
                <span>{Number((stake * 100n + all / 2n) / all)}%</span>
              </span>
              <Bar part={stake} whole={all} />
            </>
          )
        }
        figure={money(r.stake, asset)}
        note="stake"
      />
    );
  };
}

/** The latest close first, one without a close last. The rows come newest market first, which holds for the same close. */
const latestClose = (a: { closeAt: number | null }, b: { closeAt: number | null }) => (b.closeAt ?? 0) - (a.closeAt ?? 0);

/** The tabs that have rows, in their order. */
export function shelvesOf(view: AgentView): Shelf[] {
  const live = view.positions.filter((p) => p.status !== "finished");
  const done = view.positions.filter((p) => p.status === "finished");
  const held: Held[] = [...view.roles.map((r) => ({ role: r })), ...(view.juror === null ? [] : [{ juror: view.juror }])];
  const title = ({ title }: { title: string }) => title;
  // What is open comes first, the nearest close first; then what has closed, the latest first.
  const soon = ({ closeAt }: PositionRow) => (closeAt === null ? Infinity : closeAt > view.readAt ? closeAt - view.readAt : 1e12 + view.readAt - closeAt);
  const all: Record<TabId, Shelf> = {
    positions: shelf({
      id: "positions", label: "Positions", what: "markets", testid: "agent-positions", items: live, title, row: position(view),
      sorts: [
        { label: "To claim first", by: null },
        { label: "Closing soon", by: (a, b) => soon(a) - soon(b) },
        { label: "Largest", by: largest(paid) },
      ],
    }),
    finished: shelf({
      id: "finished", label: "Finished", what: "markets", testid: "agent-finished", items: done, title, row: finished(view, done),
      sorts: [
        { label: "Newest", by: latestClose },
        { label: "Largest gain", by: largest(resultOf) },
        { label: "Largest loss", by: largest((p) => (p.result === null ? null : -BigInt(p.result))) },
      ],
    }),
    trades: shelf({
      id: "trades", label: "Trades", what: "markets", testid: "agent-trades", items: view.trades, title, row: trade(view),
      sorts: [{ label: "Newest", by: null }, { label: "Largest", by: largest((t) => BigInt(t.cost)) }],
    }),
    created: shelf({
      id: "created", label: "Markets created", what: "markets", testid: "agent-created-list", items: view.created, title, row: created(view),
      sorts: [{ label: "Latest close", by: latestClose }, { label: "Most traded", by: largest((m) => BigInt(m.traded)) }],
    }),
    roles: shelf({
      id: "roles", label: "Roles", what: "roles", testid: "agent-roles", items: held, title: roleName, row: role(view),
      sorts: [
        { label: "By role", by: null },
        // The juror's stake may be in another token, which has no price here: it comes last.
        { label: "Largest stake", by: largest((h) => ("role" in h ? BigInt(h.role.stake) : null)) },
      ],
    }),
  };
  return TABS.map((id) => all[id]).filter((s) => s.count > 0);
}
