"use client";

import { useEffect, useRef, useState, type PointerEvent } from "react";
import { chartAriaLabel, consensusForecast, linePath, windowStatus, yAxisBounds, type WindowView } from "../../content/market-view";
import styles from "./ForecastChart.module.css";

const W = 1000;
const L = 52;
const R = 150;
const T = 16;
const B = 300;
const MONO = "var(--font-mono), ui-monospace, monospace";

// The API caps the changed sources it lists per window and counts the rest in changesOmitted.
const changedCount = (w: WindowView) => w.changes.length + w.changesOmitted;

const pointFill = { analysed: "#2148B8", carried: "#FFFFFF", unknown: "#A6B6E3" };
// Answers whose note did not say whether they are a new analysis.
const unknownCount = (w: WindowView) => w.noNote + w.unfetched;

const pctOrNone = (v: number | null) => (v === null ? "No answers" : `${v.toFixed(1)}%`);

type Props = { windows: readonly WindowView[] };

export function ForecastChart({ windows }: Props) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<{ i: number; left: number; top: number } | null>(null);
  // Visible in the server HTML so readers without JavaScript still get the data; hidden once mounted.
  const [showTable, setShowTable] = useState(true);
  useEffect(() => setShowTable(false), []);

  const { lo, hi, ticks } = yAxisBounds(windows);
  const last = windows.length - 1;
  const lastWindow = windows[last];
  if (!lastWindow) return null;
  const x = (i: number) => (last === 0 ? L : L + (i * (W - L - R)) / last);
  const y = (v: number) => T + ((hi - v) / (hi - lo)) * (B - T);
  const path = (vals: (number | null)[]) => linePath(vals, x, y);
  const consensus = windows.map(consensusForecast);
  // The words about unknown status appear only when there is something unknown to show.
  const unknownPoint = windows.some((w) => w.consensus !== null && windowStatus(w) === "unknown");
  const unknownAnswers = windows.some((w) => unknownCount(w) > 0);
  // Labels are thinned so that neighbours keep about 48 units apart; the latest window is always labelled.
  const step = last === 0 ? 1 : Math.max(1, Math.ceil(48 / ((W - L - R) / last)));

  function onMove(e: PointerEvent<SVGRectElement>) {
    const svg = svgRef.current;
    if (!svg) return;
    const box = svg.getBoundingClientRect();
    const sx = box.width / W;
    const vx = ((e.clientX - box.left) / box.width) * W;
    const raw = last === 0 ? 0 : Math.round((vx - L) / ((W - L - R) / last));
    const i = Math.max(0, Math.min(last, raw));
    const w = windows[i];
    if (!w) return;
    let left = x(i) * sx + 14;
    // The tooltip is wider when its last line also counts the unknown answers.
    const tipWidth = unknownAnswers ? 250 : 200;
    if (left + tipWidth > box.width) left = x(i) * sx - tipWidth - 14;
    setHover({ i, left: Math.max(0, left), top: Math.max(0, y(consensusForecast(w) ?? lo) * sx - 20) });
  }

  const hw = hover === null ? null : windows[hover.i];

  return (
    <div>
      <div className={styles.head}>
        <div>
          <h2 id="fc-h" className={styles.title}>Forecast history</h2>
          <p className={styles.lede}>
            Probability of YES at each closed forecast window, daily and before close. The axis shows {lo}–{hi}%.
          </p>
        </div>
        <button
          className={styles.toggle}
          type="button"
          aria-controls="forecast-table"
          aria-expanded={showTable}
          onClick={() => setShowTable((v) => !v)}
        >
          {showTable ? "Hide table" : "Show table"}
        </button>
      </div>
      <div className={styles.legend}>
        <span><i className={styles.sw} aria-hidden="true" />Consensus</span>
        <span><i className={`${styles.pt} ${styles.ptFilled}`} aria-hidden="true" />New analysis</span>
        <span><i className={`${styles.pt} ${styles.ptHollow}`} aria-hidden="true" />All answers carried forward</span>
        {unknownPoint && <span><i className={`${styles.pt} ${styles.ptUnknown}`} aria-hidden="true" />Analysis status unknown</span>}
        <span><i className={styles.mk} aria-hidden="true" />Source changed (reported)</span>
      </div>
      <div className={styles.wrap}>
        <svg ref={svgRef} viewBox="0 0 1000 340" role="img" aria-label={chartAriaLabel(windows)}>
          {ticks.map((v) => (
            <g key={v}>
              <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="#24232126" strokeWidth={1} />
              <text x={L - 10} y={y(v) + 4} textAnchor="end" fontSize={12} fill="#242321b3" fontFamily={MONO}>{v}%</text>
            </g>
          ))}
          {windows.map((w, i) =>
            (last - i) % step === 0 ? (
              <text key={w.key} x={x(i)} y={B + 24} textAnchor="middle" fontSize={12} fill="#242321b3" fontFamily={MONO}>{w.date.slice(5)}</text>
            ) : null,
          )}
          <path d={path(consensus)} fill="none" stroke="#2148B8" strokeWidth={2} strokeLinejoin="round" />
          {windows.map((w, i) => {
            const v = consensus[i];
            // A window with no answers has no consensus: the line has a gap and there is no point.
            if (v === null || v === undefined) return null;
            const status = windowStatus(w);
            return (
              <circle
                key={w.key}
                data-testid="chart-point"
                data-window={w.date}
                data-status={status}
                data-carried={status === "carried" ? "true" : "false"}
                cx={x(i)}
                cy={y(v)}
                r={4}
                fill={pointFill[status]}
                stroke="#2148B8"
                strokeWidth={2}
                pointerEvents="none"
              />
            );
          })}
          {windows.map((w, i) =>
            changedCount(w) === 0 ? null : (
              <polygon
                key={w.key}
                data-testid="chart-change-marker"
                data-window={w.date}
                points={`${x(i)},${B - 12} ${x(i) - 6},${B} ${x(i) + 6},${B}`}
                fill="#C65F38"
                pointerEvents="none"
              />
            ),
          )}
          {hover !== null && (
            <line x1={x(hover.i)} x2={x(hover.i)} y1={T} y2={B} stroke="#242321" strokeWidth={1} opacity={0.35} />
          )}
          <rect
            className={styles.hit}
            data-testid="chart-hit"
            x={L - 20}
            y={0}
            width={W - L - R + 40}
            height={B + 10}
            fill="transparent"
            onPointerMove={onMove}
            onPointerLeave={() => setHover(null)}
          />
        </svg>
        {hw && hover && (
          <div className={styles.tip} style={{ left: hover.left, top: hover.top }} data-testid="chart-tip">
            <span className={`mono ${styles.when}`}>{hw.date}</span>
            <div><span>Consensus</span><b>{pctOrNone(consensusForecast(hw))}</b></div>
            <div><span>Sources changed: {changedCount(hw)} (reported)</span></div>
            <div><span>New analysis {hw.analysed}, carried {hw.carried}{unknownAnswers && `, unknown ${unknownCount(hw)}`}</span></div>
          </div>
        )}
      </div>
      <div className={styles.tableWrap} id="forecast-table" hidden={!showTable}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Window</th>
              <th className={styles.num}>Consensus</th>
              <th className={styles.num}>Signed forecasts</th>
              <th className={styles.num}>{unknownAnswers ? "New analysis / carried / unknown" : "New analysis / carried"}</th>
              <th className={styles.num}>Sources changed</th>
            </tr>
          </thead>
          <tbody>
            {windows.map((w) => (
              <tr key={w.key}>
                <td>{w.date}</td>
                <td className={styles.num}><b>{pctOrNone(consensusForecast(w))}</b></td>
                <td className={styles.num}>{w.forecasters}</td>
                <td className={styles.num}>{w.analysed} / {w.carried}{unknownAnswers && ` / ${unknownCount(w)}`}</td>
                <td className={styles.num}>{changedCount(w)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className={styles.note}>
        Consensus is track-record-weighted. A gap means no answers in that window. New analysis and sources changed are reported by the forecasters.
        {(unknownPoint || unknownAnswers) && " Unknown means that no note read for the answer states, in the expected format, whether it is a new analysis."}
      </p>
    </div>
  );
}
