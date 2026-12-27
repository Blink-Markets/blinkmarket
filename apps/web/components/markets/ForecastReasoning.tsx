"use client";

import { useEffect, useRef, useState } from "react";
import { NO_CONTENT_HASH } from "@blink/schemas";
import { formatUnixUtc } from "../../content/market-view";
import { ReaderError, getContentJson, listForecastWindows, listForecasts, type getFreshness } from "../../lib/api/reader.ts";
import { reasoningOf } from "../../lib/api/to-view.ts";
import { failureMessage, type Failure } from "./read-failure.ts";
import styles from "./ForecastReasoning.module.css";

// Each signed answer of a closed window with the reasoning its forecaster published. The text is untrusted:
// it is drawn as React text only, with no link, no HTML and no markdown. Nothing is read for a market with
// no answered window, and an older window only on a click: the public API limits how often it can be read.

type FreshnessWindows = Awaited<ReturnType<typeof getFreshness>>["windows"];
type ForecastWindows = Awaited<ReturnType<typeof listForecastWindows>>;
type Forecast = Awaited<ReturnType<typeof listForecasts>>["items"][number];

type Note =
  | { state: "reading" }
  | { state: "text"; text: string }
  | { state: "none" }
  /** No such content, or content that is not a note about this answer. */
  | { state: "unreadable" }
  | ({ state: "failed" } & Failure);

type Answer = Forecast & { horizon: number; scheduledAt: number; note: Note };

type WindowRead =
  | { phase: "reading" }
  | ({ phase: "failed" } & Failure)
  | { phase: "ready"; answers: Answer[]; more: boolean };

function failure(reason: unknown): Failure {
  return reason instanceof ReaderError
    ? { kind: reason.kind, retryAfterSeconds: reason.retryAfterSeconds }
    : { kind: "UNREACHABLE" };
}

// failureMessage's words for a 404 name the freshness windows, which these reads are not.
const listMessage = (f: Failure) => (f.kind === "NOT_FOUND" ? "The API did not return the answers." : failureMessage(f));

async function readNote(marketId: string, answer: Answer): Promise<Note> {
  if (answer.contentHash === NO_CONTENT_HASH) return { state: "none" };
  try {
    const body = await getContentJson(answer.contentHash);
    const text = reasoningOf(body, { marketId, forecaster: answer.forecaster, horizon: answer.horizon, scheduledAt: answer.scheduledAt });
    return text === null ? { state: "unreadable" } : text === "" ? { state: "none" } : { state: "text", text };
  } catch (reason) {
    const f = failure(reason);
    return f.kind === "NOT_FOUND" || f.kind === "INVALID" ? { state: "unreadable" } : { state: "failed", ...f };
  }
}

/**
 * Reads the answers of the closed windows with this deadline, then each answer's note. `emit` gets every
 * step, so the probabilities show before the notes and one failed note hides nothing. With `kept` (a
 * retry) only the notes that did not load are read again.
 */
async function readWindow(
  marketId: string,
  windows: ForecastWindows,
  scheduledAt: number,
  kept: { answers: Answer[]; more: boolean } | null,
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
          .map((item): Answer => ({ ...item, horizon: closed[i]!.horizon, scheduledAt, note: { state: "reading" } })),
      );
      more = pages.some((page) => page.more);
    } catch (reason) {
      emit({ phase: "failed", ...failure(reason) });
      return;
    }
  } else {
    more = kept.more;
    answers = kept.answers.map((a): Answer => (a.note.state === "failed" ? { ...a, note: { state: "reading" } } : a));
  }
  emit({ phase: "ready", answers, more });
  await Promise.all(
    answers
      .filter((a) => a.note.state === "reading")
      .map(async (answer) => {
        const note = await readNote(marketId, answer);
        answers = answers.map((a) => (a.submissionId === answer.submissionId ? { ...a, note } : a));
        emit({ phase: "ready", answers, more });
      }),
  );
}

function AnswerItem({ answer, showHorizon }: { answer: Answer; showHorizon: boolean }) {
  const { forecaster, note } = answer;
  const short = `${forecaster.slice(0, 6)}…${forecaster.slice(-4)}`;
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

function WindowAnswers({ id, windows, scheduledAt }: { id: string; windows: ForecastWindows; scheduledAt: number }) {
  const [read, setRead] = useState<WindowRead>({ phase: "reading" });
  const [attempt, setAttempt] = useState(0);
  // What was listed and read so far, so that a retry reads only what did not load.
  const kept = useRef<{ answers: Answer[]; more: boolean } | null>(null);

  useEffect(() => {
    // As in LiveMarket: a response that arrives after the component was left is dropped.
    let active = true;
    void readWindow(id, windows, scheduledAt, kept.current, (next) => {
      if (!active) return;
      if (next.phase === "ready") kept.current = next;
      setRead(next);
    });
    return () => {
      active = false;
    };
  }, [id, windows, scheduledAt, attempt]);

  // Offered once nothing is still being read, so that a retry never asks for a note twice.
  const failed =
    read.phase === "failed" ||
    (read.phase === "ready" &&
      read.answers.some((a) => a.note.state === "failed") &&
      !read.answers.some((a) => a.note.state === "reading"));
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
      {failed && (
        <button className={styles.button} type="button" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
      )}
    </div>
  );
}

function AnsweredWindows({ id, deadlines }: { id: string; deadlines: readonly number[] }) {
  const [list, setList] = useState<{ windows: ForecastWindows } | { failure: Failure } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState(1);

  useEffect(() => {
    let active = true;
    void listForecastWindows(id).then(
      (windows) => active && setList({ windows }),
      (reason: unknown) => active && setList({ failure: failure(reason) }),
    );
    return () => {
      active = false;
    };
  }, [id, attempt]);

  if (list === null) return <p className={styles.state} role="status">Reading the answers from the public API.</p>;
  if ("failure" in list) {
    return (
      <div className={styles.window}>
        <p className={styles.problem}>{listMessage(list.failure)}</p>
        <button
          className={styles.button}
          type="button"
          onClick={() => {
            setList(null);
            setAttempt((n) => n + 1);
          }}
        >
          Try again
        </button>
      </div>
    );
  }
  return (
    <>
      {deadlines.slice(0, shown).map((scheduledAt) => (
        <WindowAnswers key={scheduledAt} id={id} windows={list.windows} scheduledAt={scheduledAt} />
      ))}
      {shown < deadlines.length && (
        <button className={`${styles.button} ${styles.earlier}`} type="button" onClick={() => setShown((n) => n + 1)}>
          Show an earlier window
        </button>
      )}
    </>
  );
}

/** `windows` are the closed windows of the freshness response. */
export function ForecastReasoning({ id, windows }: { id: string; windows: FreshnessWindows }) {
  // Newest first.
  const deadlines = windows
    .filter((w) => w.answers > 0 && formatUnixUtc(w.scheduledAt) !== null)
    .map((w) => w.scheduledAt)
    .sort((a, b) => b - a);
  return (
    <>
      <p className={styles.lede}>
        Each agent&apos;s signed probability of YES, with the reasoning it published. The reasoning is in the
        agent&apos;s own words and is not checked by Blink. Answers stay sealed until their window closes.
      </p>
      {deadlines.length === 0 ? (
        <p className={styles.none}>No closed forecast window has an answer yet.</p>
      ) : (
        <AnsweredWindows id={id} deadlines={deadlines} />
      )}
    </>
  );
}
