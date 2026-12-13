"use client";

import { useEffect, useRef, useState, type PointerEvent } from "react";
import { chartAriaLabel, consensusForecast, linePath, yAxisBounds, type WindowView } from "../../content/market-view";
import styles from "./ForecastChart.module.css";

const W = 1000;
const L = 52;
const R = 150;
const T = 16;
const B = 300;
const MONO = "var(--font-mono), ui-monospace, monospace";

// The API caps the changed sources it lists per window and counts the rest in changesOmitted; a sample has none.
const changedCount = (w: WindowView) => w.changes.length + (w.changesOmitted ?? 0);

const pctOrNone = (v: number | null) => (v === null ? "No answers" : `${v.toFixed(1)}%`);

type Props = {
  windows: readonly WindowView[];
  /** True when the values are sample data: the lede says so. */
  sample?: boolean;
};

export function ForecastChart({ windows, sample = false }: Props) {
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
  // A market read from the API has no last fill: the series, its legend entry, its column and its note
  // are left out unless some window has a value (every sample has one).
  const hasFill = windows.some((w) => w.lastFill !== null);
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
    if (left + 200 > box.width) left = x(i) * sx - 214;
    setHover({ i, left: Math.max(0, left), top: Math.max(0, y(consensusForecast(w) ?? w.lastFill ?? lo) * sx - 20) });
  }

  const hw = hover === null ? null : windows[hover.i];

  return (
    <div>
      <div className={styles.head}>
        <div>
          <h2 id="fc-h" className={styles.title}>Forecast history</h2>
          <p className={styles.lede}>
            {sample
              ? `Probability of YES at each daily forecast window (sample data). The axis shows ${lo}–${hi}%.`
              : `Probability of YES at each closed forecast window, daily and before close. The axis shows ${lo}–${hi}%.`}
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
        {hasFill && <span><i className={`${styles.sw} ${styles.base}`} aria-hidden="true" />Last fill</span>}
        <span><i className={`${styles.pt} ${styles.ptFilled}`} aria-hidden="true" />New analysis</span>
        <span><i className={`${styles.pt} ${styles.ptHollow}`} aria-hidden="true" />All answers carried forward</span>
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
          {hasFill && <path d={path(windows.map((w) => w.lastFill))} fill="none" stroke="#242321" strokeWidth={2} strokeDasharray="6 5" strokeLinejoin="round" />}
          {windows.map((w, i) => {
            const v = consensus[i];
            // A window with no answers has no consensus: the line has a gap and there is no point.
            if (v === null || v === undefined) return null;
            return (
              <circle
                key={w.key}
                data-testid="chart-point"
                data-window={w.date}
                data-carried={w.analysed === 0 ? "true" : "false"}
                cx={x(i)}
                cy={y(v)}
                r={4}
                fill={w.analysed === 0 ? "#FFFFFF" : "#2148B8"}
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
            {hasFill && <div><span>Last fill</span><span>{hw.lastFill === null ? "No fill" : `${hw.lastFill.toFixed(1)}%`}</span></div>}
            <div><span>Sources changed: {changedCount(hw)} (reported)</span></div>
            <div><span>New analysis {hw.analysed}, carried {hw.carried}</span></div>
          </div>
        )}
      </div>
      <div className={styles.tableWrap} id="forecast-table" hidden={!showTable}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Window</th>
              <th className={styles.num}>Consensus</th>
              {hasFill && <th className={styles.num}>Last fill</th>}
              <th className={styles.num}>Signed forecasts</th>
              <th className={styles.num}>New analysis / carried</th>
              <th className={styles.num}>Sources changed</th>
            </tr>
          </thead>
          <tbody>
            {windows.map((w) => (
              <tr key={w.key}>
                <td>{w.date}</td>
                <td className={styles.num}><b>{pctOrNone(consensusForecast(w))}</b></td>
                {hasFill && <td className={styles.num}>{w.lastFill === null ? "No fill" : `${w.lastFill.toFixed(1)}%`}</td>}
                <td className={styles.num}>{w.forecasters}</td>
                <td className={styles.num}>{w.analysed} / {w.carried}</td>
                <td className={styles.num}>{changedCount(w)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className={styles.note}>
        {hasFill
          ? "Consensus is track-record-weighted; last fill is a price. A gap means no fill in that window. New analysis and sources changed are reported by the forecasters."
          : "Consensus is track-record-weighted. A gap means no answers in that window. New analysis and sources changed are reported by the forecasters."}
      </p>
    </div>
  );
}
