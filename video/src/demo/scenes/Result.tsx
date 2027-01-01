import { AbsoluteFill } from "remotion";
import { ROLES } from "../../roles.ts";
import { useShotTime } from "../../shot-time.ts";
import { Agent } from "../../ui/Agent.tsx";
import { clamp, popIn } from "../../ui/motion.ts";
import { KineticLine } from "../../ui/Type.tsx";
import { elapsedLabel, type DemoRun } from "../run.ts";
import { demoScript } from "../script.ts";
import { fill } from "../text.ts";
import { SampleBadge } from "../ui.tsx";

const s = demoScript.result;
const TILE = { width: 520, height: 250, gapX: 40, gapY: 36, left: 150, top: 330 };

/** The run's own checks: whether the invariants held, and what the run did. */
export function Result({ run }: { run: DemoRun }) {
  const t = useShotTime();
  const { summary } = run;
  const passed = summary.invariantsPassed;
  const tiles: { label: string; color: string; figure?: number }[] = [
    { label: s.stats.invariants.label, color: passed ? "#2f9e6e" : "#d4562f" },
    { label: s.stats.markets.label, color: "#2148b8", figure: summary.markets },
    { label: s.stats.fills.label, color: "#d4562f", figure: summary.fills },
    { label: s.stats.agents.label, color: "#7a5cd6", figure: summary.agents },
    { label: s.stats.transactions.label, color: "#2f9fd0", figure: summary.transactions },
    { label: s.stats.duration.label, color: "#1d1c1a", figure: summary.durationSeconds },
  ];
  return <AbsoluteFill style={{ background: "#f4f1ea" }}>
    <SampleBadge show={run.sample} />
    <div style={{ position: "absolute", left: 0, right: 0, top: 70, textAlign: "center", fontSize: 128, lineHeight: 1.02, letterSpacing: "-.045em" }}><KineticLine line={s.title} at={.2} underlineAt={1.3} /></div>
    {tiles.map((tile, i) => {
      const at = 2.2 + i * .55;
      const count = clamp(t, at + .1, at + .9);
      const value = tile.figure === undefined ? (passed ? `${s.stats.invariants.pass} ✓` : fill(s.stats.invariants.fail, { n: summary.failures })) : i === 5 ? elapsedLabel(tile.figure * count) : String(Math.round(tile.figure * count));
      return <div key={tile.label} style={{ position: "absolute", left: TILE.left + (i % 3) * (TILE.width + TILE.gapX), top: TILE.top + Math.floor(i / 3) * (TILE.height + TILE.gapY), width: TILE.width, height: TILE.height, boxSizing: "border-box", padding: "30px 38px", borderRadius: 32, background: "white", boxShadow: "0 15px 31px -17px #0005", opacity: clamp(t, at, at + .2), transform: `scale(${.8 + .2 * popIn(t, at)})` }}>
        <div style={{ fontSize: 32, opacity: .6 }}>{tile.label}</div>
        <div style={{ marginTop: 14, fontSize: i === 0 ? 100 : 128, fontWeight: 700, letterSpacing: "-.04em", color: tile.color, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>{value}</div>
      </div>;
    })}
    {ROLES.map((role, i) => <Agent key={role.id} role={role.id} size={97.152} x={(12 + 10.5 * i) * 19.2} y={915} t={t} pose={{ pop: 6 + .12 * i, sway: 6 + .12 * i }} />)}
  </AbsoluteFill>;
}
