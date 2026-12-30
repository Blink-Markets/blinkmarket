"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { dayWords, type Step } from "../../content/agent-view.ts";
import { scaleTicks, tickWords } from "../../content/chart-scale.ts";
import styles from "./ResultCard.module.css";

const HEIGHT = 210;
const [TOP, RIGHT, BOTTOM] = [10, 8, 26];
/** The width of one character of the axis labels (11px monospace). */
const CHARACTER = 6.6;
const DAY = 86_400;

type Props = {
  /** The markets in the range, in the order they closed. */
  steps: readonly Step[];
  /** The ends of the time axis, in unix seconds. */
  start: number;
  end: number;
  decimals: number;
  /** The step the crosshair is on, or null. */
  at: number | null;
  onAt: (step: number | null) => void;
  /** What a step says, for assistive technology. */
  words: (step: number) => string;
  /** The line is drawn from left to right. */
  draw: boolean;
};

/**
 * A step line of the results added up by market close: cobalt above zero, terracotta below. The pointer, a finger or the
 * arrow keys move a crosshair to the nearest step. Numbers here only place pixels.
 */
export function ResultChart({ steps, start, end, decimals, at, onAt, words, draw }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  useEffect(() => {
    const element = box.current!;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry!.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const one = 10 ** decimals;
  const values = steps.map((step) => Number(step.total) / one);
  const { min, max, ticks } = scaleTicks(Math.min(0, ...values), Math.max(0, ...values));
  const labels = ticks.map(tickWords);
  const left = Math.ceil(Math.max(...labels.map((label) => label.length)) * CHARACTER) + 8;
  const x = (time: number) => left + ((time - start) / (end - start)) * (width - left - RIGHT);
  const y = (value: number) => TOP + ((max - value) / (max - min)) * (HEIGHT - TOP - BOTTOM);
  const zero = y(0);

  let line = `M${x(start)} ${zero}`;
  steps.forEach((step, i) => (line += `H${x(step.at)}V${y(values[i]!)}`));
  line += `H${x(end)}`;

  const last = steps.length - 1;
  const chosen = at === null || at > last ? null : at;
  const here = chosen ?? last;
  const dot = chosen === null ? { x: x(end), value: values[last] ?? 0, below: (steps[last]?.total ?? "0").startsWith("-") } : { x: x(steps[chosen]!.at), value: values[chosen]!, below: steps[chosen]!.total.startsWith("-") };

  const count = width < 420 ? 3 : 5;
  const timeLabel = (time: number) => (end - start <= 2 * DAY ? new Date(time * 1000).toISOString().slice(11, 16) : dayWords(time));

  const nearest = (event: PointerEvent<SVGSVGElement>) => {
    if (steps.length === 0) return;
    const pointer = event.clientX - event.currentTarget.getBoundingClientRect().left;
    onAt(steps.reduce((best, step, i) => (Math.abs(x(step.at) - pointer) < Math.abs(x(steps[best]!.at) - pointer) ? i : best), 0));
  };
  const keys = (event: KeyboardEvent<SVGSVGElement>) => {
    if (event.key === "Escape") return onAt(null);
    const to = { ArrowLeft: here - 1, ArrowDown: here - 1, ArrowRight: here + 1, ArrowUp: here + 1, Home: 0, End: last }[event.key];
    if (to === undefined || steps.length === 0) return;
    event.preventDefault();
    onAt(Math.max(0, Math.min(last, to)));
  };

  const name = "Trading result added up by when each market closed";
  return (
    <div className={styles.plot} ref={box}>
      {width > 0 && (
        <svg
          width={width}
          height={HEIGHT}
          viewBox={`0 0 ${width} ${HEIGHT}`}
          data-testid="agent-chart"
          data-sweep={draw ? "" : undefined}
          {...(steps.length === 0
            ? { role: "img", "aria-label": `${name}: no market closed in this time` }
            : { role: "slider", tabIndex: 0, "aria-label": name, "aria-valuemin": 1, "aria-valuemax": steps.length, "aria-valuenow": here + 1, "aria-valuetext": words(here) })}
          onPointerMove={nearest}
          onPointerDown={nearest}
          // A finger leaves as it is lifted: what it pointed at stays, until the page is scrolled or something else is used.
          onPointerLeave={(event) => event.pointerType !== "touch" && onAt(null)}
          onPointerCancel={() => onAt(null)}
          onBlur={() => onAt(null)}
          onKeyDown={keys}
        >
          <defs>
            {/* A line at zero is drawn whole, in the first colour. */}
            <clipPath id={`above${id}`}><rect x="0" y="0" width={width} height={zero + 1} /></clipPath>
            <clipPath id={`below${id}`}><rect x="0" y={zero + 1} width={width} height={Math.max(0, HEIGHT - zero - 1)} /></clipPath>
          </defs>
          {ticks.map((tick, i) => (
            <g key={tick}>
              <line className={tick === 0 ? styles.zero : styles.grid} x1={left} x2={width - RIGHT} y1={y(tick)} y2={y(tick)} />
              <text x={left - 8} y={y(tick) + 4} textAnchor="end">{labels[i]}</text>
            </g>
          ))}
          {Array.from({ length: count }, (_, i) => {
            const time = start + ((end - start) * (i + 0.5)) / count;
            return <text key={i} x={x(time)} y={HEIGHT - 6} textAnchor="middle">{timeLabel(time)}</text>;
          })}
          {([["above", styles.above], ["below", styles.below]] as const).map(([side, colour]) => (
            <g key={side} className={colour} clipPath={`url(#${side}${id})`}>
              <path className={styles.wash} d={`${line}V${zero}Z`} />
              <path className={styles.line} d={line} pathLength={1} data-testid={`agent-line-${side}`} />
            </g>
          ))}
          {chosen !== null && <line className={styles.cross} data-testid="agent-crosshair" x1={dot.x} x2={dot.x} y1={TOP} y2={HEIGHT - BOTTOM} />}
          {steps.length > 0 && <circle className={dot.below ? `${styles.dot} ${styles.below}` : `${styles.dot} ${styles.above}`} cx={dot.x} cy={y(dot.value)} r="5" />}
        </svg>
      )}
    </div>
  );
}
