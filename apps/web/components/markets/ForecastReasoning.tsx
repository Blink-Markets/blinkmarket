"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { NO_CONTENT_HASH } from "@blink/schemas";
import { formatUnixUtc } from "../../content/market-view";
import { ANSWERS_PER_PAGE, ReaderError, type getFreshness, type listForecastWindows } from "../../lib/api/reader.ts";
import { reasoningOf, tradeReasoningOf } from "../../lib/api/to-view.ts";
import { TradeReasoning, type TradeRead } from "./TradeReasoning";
import { shortHex } from "./TransactionLink";
import { failureMessage, failureOf as failure, type Failure } from "./read-failure.ts";
import { getContentJson, listForecasts } from "./recent-answers.ts";
import { RecentReads } from "./recent-reads.ts";
import styles from "./ForecastReasoning.module.css";

// Each signed answer of a closed window with the reasoning its forecaster published, and under them what the
// agents published about their trades (TradeReasoning draws it). The text is untrusted:
// it is drawn as React text only, with no link, no HTML and no markdown. No answer is read for a market
// with no answered window, and an older window only on a click: the public API limits how often it can be read.

type FreshnessWindows = Awaited<ReturnType<typeof getFreshness>>["windows"];
type ForecastWindows = Awaited<ReturnType<typeof listForecastWindows>>;
/** What the read of a market's window list came to; null while it is being read. */
export type WindowList = { windows: ForecastWindows } | { failure: Failure } | null;
type Forecast = Awaited<ReturnType<typeof listForecasts>>["items"][number];

type Note =
  | { state: "reading" }
  | { state: "text"; text: string }
  | { state: "none" }
  /** No such content, or content that is not a note about this answer. */
  | { state: "unreadable" }
  | ({ state: "failed" } & Failure);

type Answer = Forecast & { horizon: number; scheduledAt: number; note: Note; tradeRead: TradeRead };

/** The reads of `detail` documents of one window, by hash: one for each, however many notes name it. */
type Details = Map<string, Promise<TradeRead>>;

type WindowRead =
  | { phase: "reading" }
  | ({ phase: "failed" } & Failure)
  | { phase: "ready"; answers: Answer[]; more: boolean };

// failureMessage's words for a 404 name the freshness windows, which these reads are not.
const listMessage = (f: Failure) => (f.kind === "NOT_FOUND" ? "The API did not return the answers." : failureMessage(f));

async function readNote(marketId: string, answer: Answer): Promise<{ note: Note; tradeRead: TradeRead }> {
  const nothing: TradeRead = { state: "none" };
  if (answer.contentHash === NO_CONTENT_HASH) return { note: { state: "none" }, tradeRead: nothing };
  try {
    const body = await getContentJson(answer.contentHash);
    const text = reasoningOf(body, { marketId, forecaster: answer.forecaster, horizon: answer.horizon, scheduledAt: answer.scheduledAt });
    if (text === null) return { note: { state: "unreadable" }, tradeRead: nothing };
    return { note: text === "" ? { state: "none" } : { state: "text", text }, tradeRead: tradeOfNote(body) };
  } catch (reason) {
    const f = failure(reason);
    const note: Note = f.kind === "NOT_FOUND" || f.kind === "INVALID" ? { state: "unreadable" } : { state: "failed", ...f };
    return { note, tradeRead: nothing };
  }
}

/** The trade reasoning of a note that belongs to its answer: its own, else the document its `detail` names. */
function tradeOfNote(body: unknown): TradeRead {
  const reasoning = tradeReasoningOf(body);
  if (reasoning !== null) return { state: "shown", reasoning };
  const { detail } = body as { detail?: unknown };
  return typeof detail === "string" && /^0x[0-9a-fA-F]{64}$/.test(detail) && detail !== NO_CONTENT_HASH
    ? { state: "reading", hash: detail.toLowerCase() }
    : { state: "none" };
}

/** A document that is missing or cannot be read holds nothing to show; one that did not load can be tried again. */
async function readDetail(hash: string): Promise<TradeRead> {
  try {
    const reasoning = tradeReasoningOf(await getContentJson(hash));
    return reasoning === null ? { state: "none" } : { state: "shown", reasoning };
  } catch (reason) {
    const f = failure(reason);
    return f.kind === "NOT_FOUND" || f.kind === "INVALID" ? { state: "none" } : { state: "failed", hash, ...f };
  }
}

/**
 * Reads the answers of the closed windows with this deadline, then each answer's note and the document the
 * note names. `emit` gets every step, so the probabilities show before the notes and one failed read hides
 * nothing. With `kept` (a retry) only what did not load is read again.
 */
async function readWindow(
  marketId: string,
  windows: ForecastWindows,
  scheduledAt: number,
  kept: { answers: Answer[]; more: boolean } | null,
  details: Details,
  emit: (read: WindowRead) => void,
): Promise<void> {
  let answers: Answer[];
  let more: boolean;
  if (kept === null) {
    emit({ phase: "reading" });
    // A daily and a pre-close window can share a deadline.
    const closed = windows.filter((w) => w.status === "CLOSED" && w.scheduledAt === scheduledAt);
    try {
      if (closed.length === 0) throw new ReaderError("NOT_FOUND");
      const pages = await Promise.all(closed.map((w) => listForecasts(marketId, w.windowId)));
      answers = pages.flatMap((page, i) =>
        page.items
          .filter((item) => item.withdrawnAt === null)
          .map((item): Answer => ({ ...item, horizon: closed[i]!.horizon, scheduledAt, note: { state: "reading" }, tradeRead: { state: "none" } })),
      );
      more = pages.some((page) => page.more);
    } catch (reason) {
      emit({ phase: "failed", ...failure(reason) });
      return;
    }
  } else {
    more = kept.more;
    answers = kept.answers.map((a): Answer => {
      if (a.note.state === "failed") return { ...a, note: { state: "reading" } };
      if (a.tradeRead.state !== "failed") return a;
      details.delete(a.tradeRead.hash);
      return { ...a, tradeRead: { state: "reading", hash: a.tradeRead.hash } };
    });
  }
  emit({ phase: "ready", answers, more });
  const update = (submissionId: string, change: Partial<Answer>) => {
    answers = answers.map((a) => (a.submissionId === submissionId ? { ...a, ...change } : a));
    emit({ phase: "ready", answers, more });
  };
  await Promise.all(
    answers.map(async (answer) => {
      let { tradeRead } = answer;
      if (answer.note.state === "reading") {
        const read = await readNote(marketId, answer);
        tradeRead = read.tradeRead;
        update(answer.submissionId, read);
      }
      if (tradeRead.state !== "reading") return;
      const detail = details.get(tradeRead.hash) ?? readDetail(tradeRead.hash);
      details.set(tradeRead.hash, detail);
      update(answer.submissionId, { tradeRead: await detail });
    }),
  );
}

function AnswerItem({ answer, showHorizon }: { answer: Answer; showHorizon: boolean }) {
  const { forecaster, note } = answer;
  const short = shortHex(forecaster);
  return (
    <li className={styles.answer} data-testid="reasoning-answer" data-note={note.state}>
      <p className={styles.head}>
        <b className={styles.probability}>{(answer.probabilityBps / 100).toFixed(1)}% YES</b>
        <span className={styles.meta} title={forecaster}>
          {short}
        </span>
        <span className={styles.meta}>Received {formatUnixUtc(answer.receivedAt) ?? "Not available"}</span>
        {showHorizon && <span className={styles.meta}>{answer.horizon === 0 ? "Daily window" : "Pre-close window"}</span>}
      </p>
      {note.state === "text" ? (
        // A long text scrolls inside its box, so the box can be reached and scrolled from the keyboard.
        <p className={styles.text} dir="auto" data-testid="reasoning-text" tabIndex={0} role="group" aria-label={`Reasoning from ${short}`}>
          {note.text}
        </p>
      ) : (
        <p className={styles.state}>
          {note.state === "reading" && "Reading the reasoning."}
          {note.state === "none" && "No reasoning was published with this answer."}
          {note.state === "unreadable" && "The note published with this answer could not be read."}
          {note.state === "failed" && `The reasoning did not load. ${failureMessage(note)}`}
        </p>
      )}
    </li>
  );
}

function WindowAnswers({ id, windows, scheduledAt, onSettled }: { id: string; windows: ForecastWindows; scheduledAt: number; onSettled: (scheduledAt: number) => void }) {
  const [read, setRead] = useState<WindowRead>({ phase: "reading" });
  const [attempt, setAttempt] = useState(0);
  // What was listed and read so far, so that a retry reads only what did not load.
  const kept = useRef<{ answers: Answer[]; more: boolean } | null>(null);
  const details = useRef<Details>(new Map());

  useEffect(() => {
    // As in LiveMarket: a response that arrives after the component was left is dropped.
    let active = true;
    void readWindow(id, windows, scheduledAt, kept.current, details.current, (next) => {
      if (!active) return;
      if (next.phase === "ready") kept.current = next;
      setRead(next);
    });
    return () => {
      active = false;
    };
  }, [id, windows, scheduledAt, attempt]);

  // Nothing is still being read: the notes and the documents about the trades have loaded or failed.
  const settled =
    read.phase === "failed" ||
    (read.phase === "ready" && !read.answers.some((a) => a.note.state === "reading" || a.tradeRead.state === "reading"));
  // Offered once settled, so that a retry never asks for anything twice.
  const failed =
    settled && (read.phase === "failed" || read.answers.some((a) => a.note.state === "failed" || a.tradeRead.state === "failed"));
  // Before the paint that draws the last of it, so that the room kept for it is given back in the same frame.
  useLayoutEffect(() => {
    if (settled) onSettled(scheduledAt);
  }, [settled, scheduledAt, onSettled]);
  const horizons = read.phase === "ready" ? new Set(read.answers.map((a) => a.horizon)).size : 0;

  return (
    <div className={styles.window}>
      <h3 className={styles.h3}>Window of {formatUnixUtc(scheduledAt)}</h3>
      {read.phase === "reading" && <p className={styles.state} role="status">Reading the answers from the public API.</p>}
      {read.phase === "failed" && <p className={styles.problem}>{listMessage(read)}</p>}
      {read.phase === "ready" &&
        (read.answers.length === 0 ? (
          <p className={styles.state}>No answer to show in this window.</p>
        ) : (
          <ol className={styles.answers}>
            {read.answers.map((answer) => (
              <AnswerItem key={answer.submissionId} answer={answer} showHorizon={horizons > 1} />
            ))}
          </ol>
        ))}
      {read.phase === "ready" && read.more && (
        <p className={styles.state}>More answers were submitted in this window than are shown here.</p>
      )}
      {read.phase === "ready" && <TradeReasoning answers={read.answers} />}
      {failed && (
        <button className={styles.button} type="button" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
      )}
    </div>
  );
}

/** How the section was left on each market: the windows shown, for which answers, and its size once they were all there. */
const left = new RecentReads<{ shown: number; newest: number; answers: number; width: number; height: number | null }>(10);

function AnsweredWindows({ id, deadlines, answers, list, retry }: { id: string; deadlines: readonly number[]; answers: number; list: WindowList; retry: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(() => left.peek(id)?.shown ?? 1);
  // The answers are drawn after the page. Room is kept for them, so that they push little down: the height the
  // section was left with for the same answers, which lets the browser restore a scroll position below it, or a low
  // guess for the answers that are drawn. It is given back as soon as everything shown has loaded or failed.
  const newest = deadlines[0]!;
  const [height, setHeight] = useState<number | undefined>(() => {
    const known = left.peek(id);
    const same = known !== undefined && known.newest === newest && known.answers === answers;
    return (same ? known.height : null) ?? 60 + 100 * Math.min(answers, ANSWERS_PER_PAGE);
  });
  // A refresh can bring a newer window while the section is on screen. Its answers are not read yet, so the
  // section keeps the height it has (the old answers are still drawn here) until they are.
  const [drawn, setDrawn] = useState(newest);
  if (drawn !== newest) {
    setDrawn(newest);
    setHeight(box.current?.getBoundingClientRect().height);
  }
  const [settled, setSettled] = useState<ReadonlySet<number>>(new Set());
  const onSettled = useCallback((scheduledAt: number) => setSettled((known) => new Set(known).add(scheduledAt)), []);
  const allSettled = list !== null && ("failure" in list || deadlines.slice(0, shown).every((scheduledAt) => settled.has(scheduledAt)));
  useLayoutEffect(() => {
    if (allSettled) setHeight(undefined);
  }, [allSettled, newest]);

  useLayoutEffect(() => {
    const element = box.current!;
    const known = left.peek(id);
    if (known !== undefined && known.width !== element.offsetWidth) setHeight(undefined);
    const release = () => setHeight(undefined);
    window.addEventListener("resize", release);
    return () => window.removeEventListener("resize", release);
  }, [id]);
  useLayoutEffect(() => {
    const element = box.current!;
    return () => {
      const { height: full } = element.getBoundingClientRect();
      left.keep(id, { shown, newest, answers, width: element.offsetWidth, height: allSettled ? full : null }, Date.now());
    };
  }, [id, shown, newest, answers, allSettled]);

  return (
    <div ref={box} className={styles.room} data-testid="reasoning-room" style={{ minHeight: height }}>
      <WindowsOf id={id} deadlines={deadlines.slice(0, shown)} list={list} retry={retry} onSettled={onSettled} />
      {list !== null && "windows" in list && shown < deadlines.length && (
        <button className={`${styles.button} ${styles.earlier}`} type="button" onClick={() => setShown((n) => n + 1)}>
          Show an earlier window
        </button>
      )}
    </div>
  );
}

function WindowsOf({ id, deadlines, list, retry, onSettled }: { id: string; deadlines: readonly number[]; list: WindowList; retry: () => void; onSettled: (scheduledAt: number) => void }) {
  if (list === null) return <p className={styles.state} role="status">Reading the answers from the public API.</p>;
  if ("failure" in list) {
    return (
      <div className={styles.window}>
        <p className={styles.problem}>{listMessage(list.failure)}</p>
        <button className={styles.button} type="button" onClick={retry}>Try again</button>
      </div>
    );
  }
  return deadlines.map((scheduledAt) => (
    <WindowAnswers key={scheduledAt} id={id} windows={list.windows} scheduledAt={scheduledAt} onSettled={onSettled} />
  ));
}

/** `windows` are the closed windows of the freshness response; `list` is read together with it, and `retry` reads it again. */
export function ForecastReasoning({ id, windows, list, retry }: { id: string; windows: FreshnessWindows; list: WindowList; retry: () => void }) {
  // Newest first.
  const answered = windows
    .filter((w) => w.answers > 0 && formatUnixUtc(w.scheduledAt) !== null)
    .sort((a, b) => b.scheduledAt - a.scheduledAt);
  const newest = answered[0];
  return (
    <>
      <p className={styles.lede}>
        Each agent&apos;s signed probability of YES, with the reasoning it published. The reasoning is in the
        agent&apos;s own words and is not checked by Blink. Answers stay sealed until their window closes.
      </p>
      {newest === undefined ? (
        <p className={styles.none}>No closed forecast window has an answer yet.</p>
      ) : (
        <AnsweredWindows id={id} deadlines={answered.map((w) => w.scheduledAt)} answers={newest.answers} list={list} retry={retry} />
      )}
    </>
  );
}
