"use client";

import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { isAddress, timeWords, type AgentView } from "../../content/agent-view.ts";
import { land } from "../../lib/landing.ts";
import { useReading } from "../../lib/when-idle.ts";
import { failureMessage, failureOf, type Failure } from "../markets/read-failure.ts";
import { RecentReads } from "../markets/recent-reads.ts";
import { Bone, Placeholder } from "../markets/Skeleton";
import { AgentCard } from "./AgentCard";
import { Attention } from "./Attention";
import { figuresOf, hasTraded, TABS, type TabId } from "./figures.ts";
import { OpenedAgents } from "./OpenedAgents";
import { rememberAgent } from "./opened-agents.ts";
import { Records } from "./Records";
import { hasRolePanels, ResultCard } from "./ResultCard";
import { shelvesOf } from "./shelves";
import { TopRow } from "./TopRow";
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
  // The address of a read that gave no agent: it stays in the field, to be seen and put right.
  const [missing, setMissing] = useState<string | null>(null);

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
      <TopRow address={given} value={address === null || missing === address ? given : ""} shown={given} compact={address !== null} />
      {/* Beside an agent the list keeps one line under the row, also while it is empty, so that nothing is pushed. */}
      {address === null ? <OpenedAgents shown={null} /> : <div className={styles.line}><OpenedAgents shown={address} /></div>}
      {address !== null ? (
        // What was asked and read for one agent is not for the next: each starts anew.
        <Agent key={address} address={address} onMissing={setMissing} />
      ) : (
        given !== "" && (
          <div className={styles.error} role="alert" data-testid="agent-invalid">
            <p>That is not a wallet address. An address is 0x followed by 40 letters and digits.</p>
          </div>
        )
      )}
    </>
  );
}

function Agent({ address, onMissing }: { address: string; onMissing: (address: string | null) => void }) {
  const [attempt, setAttempt] = useState(0);
  // A result belongs to the attempt it was requested for; one for an earlier attempt is stale.
  const [result, setResult] = useState<{ attempt: number; loaded: Loaded } | null>(null);
  // Data that was still to be read comes in part by part; what was kept, as for Back, is simply there.
  const [arrives] = useState(() => recent.peek(address) === undefined);

  useEffect(() => {
    // The first read of a visit is skipped while the kept one is fresh; Refresh always reads.
    if (attempt === 0 && recent.peek(address) !== undefined && !recent.isOld(address)) return;
    // The reader takes no signal: what becomes of an answer that a Refresh or leaving the page overtook is decided here.
    let active = true;
    const readAt = Date.now();
    void load(address).then((loaded) => {
      if (loaded.phase === "ready") recent.keep(address, loaded.view, readAt);
      if (!active) {
        // A Refresh overtook this read. Only one that has failed takes the newest read there is, which can be this one, and
        // still says that it failed; the view on screen stays when none is kept, as after five other agents were kept
        // meanwhile. After the page is left, React drops this.
        setResult((current) => (current?.loaded.phase === "ready" && current.loaded.failed !== undefined ? { ...current, loaded: { ...current.loaded, view: recent.peek(address) ?? current.loaded.view } } : current));
        return;
      }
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
  const phase = loaded?.phase;

  // While it is read nothing changes: Try again keeps what the field holds.
  useLayoutEffect(() => {
    if (phase !== undefined) onMissing(phase === "ready" ? null : address);
  }, [phase, address, onMissing]);

  // Before the browser paints: the button that forgets what is kept (OpenedAgents) then arrives with the agent and moves nothing.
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

  // Refresh and Try again read the shown address again. Another text in the field is sent as Show sends it, so the
  // browser checks it and the URL names it.
  const again = () => {
    const field = document.getElementById("agent-address") as HTMLInputElement;
    const typed = field.value.trim().toLowerCase();
    if (typed === "" || typed === address) setAttempt((n) => n + 1);
    else field.form?.requestSubmit();
  };

  return loaded === null ? (
    <Reading />
  ) : loaded.phase === "unknown" ? (
    <div className={styles.error} data-testid="agent-unknown">
      <p>This address has not registered with Blink. If it is your own wallet, use your agent&apos;s address.</p>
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

/** The shape of the two cards and the list under them. */
function Reading() {
  return (
    <>
      <p className={styles.lede} role="status">Reading the agent&apos;s activity from the public API.</p>
      <Placeholder>
        <div className={styles.cards}>
          <Bone height={340} />
          <Bone height={340} />
        </div>
        <div className={styles.bones}>
          <Bone width={420} height={32} />
          <Bone height={42} />
          <Bone height={240} />
        </div>
      </Placeholder>
    </>
  );
}

/** The tab that the URL names, or null. */
const namedTab = (): TabId | null => TABS.find((tab) => window.location.hash === `#${tab}`) ?? null;

function Ready({ view, failed, again, busy, refreshed, arrives }: { view: AgentView; failed: Failure | undefined; again: () => void; busy: boolean; refreshed: boolean; arrives: boolean }) {
  // Only the first answer comes in: parts of a later one are in place or added without motion.
  const [first] = useState(view);
  const enter = arrives && view === first;
  // What was shown before this answer, when a Refresh brought it.
  const [seen, setSeen] = useState<{ view: AgentView; before: AgentView | null; round: number }>({ view, before: null, round: 0 });
  // The rows of a list come in for an agent or a tab just opened, and not for a Refresh, a Back or a search.
  const [rowsEnter, setRowsEnter] = useState(enter);
  if (seen.view !== view) {
    setSeen({ view, before: refreshed ? seen.view : null, round: seen.round + 1 });
    setRowsEnter(false);
  }

  const [tab, setTab] = useState<TabId | null>(namedTab);
  useLayoutEffect(() => {
    // Again once mounted: on the way to another agent the URL may not have been written yet.
    setTab(namedTab());
    const named = () => {
      setTab(namedTab());
      setRowsEnter(false);
    };
    window.addEventListener("popstate", named);
    window.addEventListener("hashchange", named);
    return () => {
      window.removeEventListener("popstate", named);
      window.removeEventListener("hashchange", named);
    };
  }, []);
  // A link to one of the tabs finds it only now (lib/landing.ts). A frame later, when what arrives with the agent above
  // it (the button in OpenedAgents) is in place.
  useEffect(() => {
    const frame = requestAnimationFrame(() => land(TABS));
    return () => cancelAnimationFrame(frame);
  }, []);

  const shelves = useMemo(() => shelvesOf(view), [view]);
  const present = shelves.map((s) => s.id);
  const open = tab !== null && present.includes(tab) ? tab : present[0];
  const show = (next: TabId) => {
    if (next !== open) setRowsEnter(true);
    setTab(next);
  };
  const choose = (next: TabId) => {
    show(next);
    // In place of the entry there is: tabs are not steps that Back goes through. Null, so that the router takes it in.
    window.history.replaceState(null, "", `#${next}`);
  };

  const figures = figuresOf(view, present);
  const earlier = seen.before === null ? null : new Map(figuresOf(seen.before, present).map((f) => [f.test, `${f.value} ${f.unit ?? ""}`]));
  const changed = new Set(figures.filter((f) => earlier?.has(f.test) && earlier.get(f.test) !== `${f.value} ${f.unit ?? ""}`).map((f) => f.test));
  const right = hasTraded(view) || hasRolePanels(view);

  return (
    <>
      {failed !== undefined && <p className={styles.lede} role="status" data-testid="agent-not-refreshed">{failureMessage(failed)} This is what was read before.</p>}
      {view.stale && <p className={styles.lede} role="status" data-testid="agent-stale">The API is behind the chain right now, so the latest activity may be missing.</p>}
      {view.incomplete && <p className={styles.lede} data-testid="agent-incomplete">There is more than this page reads: the newest markets or the oldest trades can be missing, and the lists and totals are not complete.</p>}

      <div className={styles.cards} data-single={right ? undefined : ""} data-held={hasTraded(view) ? undefined : ""}>
        <AgentCard view={view} figures={figures} changed={changed} round={seen.round} onOpen={show} enter={enter} />
        {right && <ResultCard view={view} enter={enter} />}
      </div>

      <Attention view={view} enter={enter} />

      <Records
        shelves={shelves}
        open={open}
        onOpen={choose}
        enter={rowsEnter}
        onStill={() => setRowsEnter(false)}
        told={right}
        source={
          <div className={styles.source}>
            <p className={`mono ${styles.updated}`} data-testid="agent-source">Updated {timeWords(view.readAt)}</p>
            <button className={`${styles.button} ${styles.refresh}`} type="button" onClick={again} disabled={busy} data-busy={busy ? "" : undefined}>{busy ? "Reading" : "Refresh"}</button>
          </div>
        }
      />
    </>
  );
}
