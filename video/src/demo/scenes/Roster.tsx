import { AbsoluteFill } from "remotion";
import { ROLES } from "../../roles.ts";
import { useShotTime } from "../../shot-time.ts";
import { Agent } from "../../ui/Agent.tsx";
import { clamp } from "../../ui/motion.ts";
import { KineticLine } from "../../ui/Type.tsx";
import type { DemoRun } from "../run.ts";
import { demoScript } from "../script.ts";
import { rosterPopAt } from "../time.ts";
import { SampleBadge } from "../ui.tsx";

const s = demoScript.roster;
const SIZE = 118;

/** The run's agents, each with its role character, its wallet and the line that none of them shares a key. */
export function Roster({ run }: { run: DemoRun }) {
  const t = useShotTime();
  const n = run.agents.length;
  const columns = n <= 5 ? n : Math.ceil(n / 2);
  const rows = Math.ceil(n / columns);
  const cell = 1740 / columns;
  const rowTop = (row: number) => (rows === 1 ? 560 : 470 + row * 310);
  return <AbsoluteFill style={{ background: "#f4f1ea" }}>
    <SampleBadge show={run.sample} />
    <div style={{ position: "absolute", left: 0, right: 0, top: 70, textAlign: "center", fontSize: 128, lineHeight: 1.02, letterSpacing: "-.045em" }}><KineticLine line={s.title} at={.2} underlineAt={1} /></div>
    <div style={{ position: "absolute", left: 0, right: 0, top: 268, textAlign: "center", fontSize: 50, opacity: .75 * clamp(t, 1.2, 1.7), transform: `translateY(${(1 - clamp(t, 1.2, 1.7)) * 18}px)` }}>{s.subtitle}</div>
    {run.agents.map((agent, i) => {
      const at = rosterPopAt(i);
      const role = ROLES.find((r) => r.id === agent.roles[0])!;
      const cx = 90 + cell * ((i % columns) + .5);
      const top = rowTop(Math.floor(i / columns));
      const shown = clamp(t, at + .1, at + .4);
      return <div key={agent.name}>
        <Agent role={role.id} size={SIZE} x={cx - SIZE / 2} y={top} t={t} pose={{ pop: at, sway: at }} />
        <div style={{ position: "absolute", left: cx - cell / 2, width: cell, top: top + SIZE / role.aspect + 26, textAlign: "center", opacity: shown, lineHeight: 1.25 }}>
          <div style={{ fontSize: 30, fontWeight: 700 }}>{agent.name}</div>
          <div style={{ fontSize: 25, color: role.color }}>{agent.roles.map((id) => s.roleNames[id]).join(" · ")}</div>
          <div style={{ fontSize: 22, opacity: .55, fontFamily: "monospace" }}>{s.walletLabel} {agent.address}</div>
        </div>
      </div>;
    })}
  </AbsoluteFill>;
}
