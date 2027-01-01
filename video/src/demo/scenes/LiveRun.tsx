import { AbsoluteFill, Sequence } from "remotion";
import { ROLES } from "../../roles.ts";
import { useShotTime } from "../../shot-time.ts";
import { Agent } from "../../ui/Agent.tsx";
import { clamp, popIn } from "../../ui/motion.ts";
import { KineticLine } from "../../ui/Type.tsx";
import { ROLE_OF_KIND, elapsedLabel, type DemoRun, type EventKind } from "../run.ts";
import { demoScript } from "../script.ts";
import { describeStep, fill, liveCopy, reachedPhase } from "../text.ts";
import { LIVE_INTRO_BEATS, layout, liveSteps, stepBeats } from "../time.ts";
import { SampleBadge } from "../ui.tsx";

const s = demoScript.live;
const INK = "#1d1c1a";
const roleOf = (kind: EventKind) => ROLES.find((r) => r.id === ROLE_OF_KIND[kind])!;
const RAIL_LEFT = 120, RAIL_RIGHT = 1800;
const railX = (phase: number, count: number) => RAIL_LEFT + (phase * (RAIL_RIGHT - RAIL_LEFT)) / (count - 1);

/** The compressed run clock: eases from one step's real time to the next while the step plays. */
function realSeconds(run: DemoRun, rel: number, perT: number): number {
  if (rel < 0) return 0;
  const i = Math.min(run.events.length - 1, Math.floor(rel / perT));
  const from = i === 0 ? 0 : run.events[i - 1]!.t;
  const k = rel >= run.events.length * perT ? 1 : clamp(rel - i * perT, 0, 1.2) / 1.2;
  return from + (run.events[i]!.t - from) * (1 - (1 - k) ** 3);
}

function Stage({ run, index }: { run: DemoRun; index: number }) {
  const t = useShotTime();
  const event = run.events[index]!;
  const text = describeStep(run, index);
  const role = roleOf(event.kind);
  const perT = stepBeats(run.events.length) * .5;
  const out = 1 - clamp(t, perT - .3, perT);
  return <div style={{ position: "absolute", inset: 0, opacity: out }}>
    <Agent role={role.id} size={220} x={250} y={140} t={t} pose={{ pop: 0, blinkAt: [1.5], lookUp: event.kind === "forecast" ? 1 : 0 }} />
    <div style={{ position: "absolute", left: 130, width: 460, top: 395, textAlign: "center", lineHeight: 1.2, opacity: clamp(t, .1, .35) }}>
      <div style={{ fontSize: 36, fontWeight: 700 }}>{text.actor}</div>
      <div style={{ fontSize: 28, color: role.color }}>{demoScript.roster.roleNames[role.id]}</div>
    </div>
    <div style={{ position: "absolute", left: 700, right: 110, top: 80, fontSize: 84, lineHeight: 1.04, letterSpacing: "-.045em" }}><KineticLine line={{ text: text.action }} at={.1} /></div>
    {text.figure !== undefined && <div style={{ position: "absolute", left: 700, top: 285, fontSize: 110, fontWeight: 700, letterSpacing: "-.04em", color: role.color, opacity: clamp(t, .65, .8), transform: `scale(${.8 + .2 * popIn(t, .65)})`, transformOrigin: "left center", whiteSpace: "nowrap" }}>{text.figure}{text.more !== undefined && <span style={{ marginLeft: 28, fontSize: 40, fontWeight: 600, color: INK, opacity: .55 }}>{text.more}</span>}</div>}
    <div style={{ position: "absolute", left: 700, top: 450, display: "flex", gap: 20, alignItems: "center" }}>
      {text.market !== undefined && <span style={{ border: "2px solid #1d1c1a33", borderRadius: 99, padding: "6px 22px", fontSize: 32, opacity: clamp(t, .5, .7) }}>{text.market}</span>}
      {text.tx !== undefined && <span style={{ background: INK, color: "white", borderRadius: 14, padding: "8px 22px", fontSize: 34, fontFamily: "monospace", opacity: clamp(t, .95, 1.1), transform: `scale(${.85 + .15 * popIn(t, .95)})` }}>{text.tx}</span>}
    </div>
    <div style={{ position: "absolute", right: 56, top: 38, fontSize: 32, opacity: .5 * clamp(t, .2, .5) }}>{text.gap}</div>
  </div>;
}

function Note({ children, delay = .3 }: { children: string; delay?: number }) {
  const t = useShotTime();
  return <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", textAlign: "center", fontSize: 84, lineHeight: 1.08, letterSpacing: "-.04em", padding: "0 160px", opacity: clamp(t, delay, delay + .4), transform: `translateY(${(1 - clamp(t, delay, delay + .4)) * 24}px)` }}>{children}</div>;
}

/** One market's lifecycle as it ran: a step per event, the real clock compressed onto the beat grid. */
export function LiveRun({ run }: { run: DemoRun }) {
  const t = useShotTime();
  const lay = layout(run);
  const live = lay.sections.find((section) => section.id === "live")!;
  const steps = liveSteps(run);
  const perT = stepBeats(run.events.length) * .5;
  const rel = t - LIVE_INTRO_BEATS * .5;
  const index = rel < 0 ? -1 : Math.min(run.events.length, Math.floor(rel / perT));
  const current = index < 0 ? undefined : run.events[Math.min(index, run.events.length - 1)]!;
  const copy = liveCopy(run);
  const reached = reachedPhase(run, index);
  const ring = current === undefined || index >= run.events.length ? INK : roleOf(current.kind).color;
  const last = steps.at(-1)!;
  const outroFrom = last.from + last.durationInFrames - live.from;
  const real = realSeconds(run, rel, perT);
  return <AbsoluteFill style={{ background: "#f4f1ea" }}>
    <SampleBadge show={run.sample} />
    <div style={{ position: "absolute", left: 96, top: 46, fontSize: 84, lineHeight: 1.02, letterSpacing: "-.045em" }}><KineticLine line={s.title} at={.2} underlineAt={1} /></div>
    <div style={{ position: "absolute", right: 96, top: 34, textAlign: "right", lineHeight: 1.05 }}>
      <div style={{ fontSize: 28, opacity: .55 }}>{s.counterLabel}</div>
      <div style={{ fontSize: 92, fontWeight: 700, letterSpacing: "-.03em", fontVariantNumeric: "tabular-nums" }}>{elapsedLabel(real)}</div>
    </div>
    <div style={{ position: "absolute", left: 0, right: 0, top: 206, height: 90, opacity: clamp(t, .4, .8) }}>
      <div style={{ position: "absolute", left: RAIL_LEFT, width: RAIL_RIGHT - RAIL_LEFT, top: 20, height: 6, borderRadius: 3, background: "#1d1c1a1f" }} />
      <div style={{ position: "absolute", left: RAIL_LEFT, width: reached < 0 ? 0 : railX(reached, copy.phases.length) - RAIL_LEFT, top: 20, height: 6, borderRadius: 3, background: INK }} />
      {copy.phases.map((label, phase) => <div key={label}>
        <div style={{ position: "absolute", left: railX(phase, copy.phases.length) - 17, top: 6, width: 34, height: 34, boxSizing: "border-box", borderRadius: "50%", background: phase <= reached ? INK : "#f4f1ea", border: `4px solid ${phase === reached ? ring : phase < reached ? INK : "#1d1c1a40"}`, transform: `scale(${phase === reached ? 1.25 : 1})` }} />
        <div style={{ position: "absolute", left: railX(phase, copy.phases.length) - 90, width: 180, top: 52, textAlign: "center", fontSize: 26, opacity: phase <= reached ? 1 : .45 }}>{label}</div>
      </div>)}
    </div>
    <div style={{ position: "absolute", left: 96, right: 96, top: 335, height: 560, borderRadius: 40, background: "white", boxShadow: "0 31px 65px -27px #0006", overflow: "hidden", transform: `scale(${.94 + .06 * popIn(t, .1)})` }}>
      <Sequence from={0} durationInFrames={steps[0]!.from - live.from}><Note>{copy.intro}</Note></Sequence>
      {steps.map((step) => <Sequence key={step.index} from={step.from - live.from} durationInFrames={step.durationInFrames}><Stage run={run} index={step.index} /></Sequence>)}
      <Sequence from={outroFrom}><Note>{fill(copy.outro, { time: elapsedLabel(run.events.at(-1)!.t) })}</Note></Sequence>
    </div>
    <div style={{ position: "absolute", left: 120, right: 120, top: 950, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
      {run.events.map((event, i) => <i key={i} style={{ display: "block", width: i === index ? 26 : 16, height: i === index ? 26 : 16, borderRadius: "50%", background: i <= index ? roleOf(event.kind).color : "#1d1c1a24" }} />)}
    </div>
  </AbsoluteFill>;
}
