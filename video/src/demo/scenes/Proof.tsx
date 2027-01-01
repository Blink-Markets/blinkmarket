import type { ReactNode } from "react";
import { AbsoluteFill, OffthreadVideo, Sequence, staticFile } from "remotion";
import { useShotTime } from "../../shot-time.ts";
import { clamp, popIn } from "../../ui/motion.ts";
import { ShotTransition } from "../../ui/Transition.tsx";
import { KineticLine } from "../../ui/Type.tsx";
import { ProductWindow } from "../../ui/Window.tsx";
import type { DemoRun } from "../run.ts";
import { CLIP_FILES, type Clips } from "../inputs.ts";
import { demoScript } from "../script.ts";
import { FPS, PROOF_SLOT_BEATS, beatToFrame, layout } from "../time.ts";

type SlotId = "terminal" | "explorer";
const SLOTS: readonly SlotId[] = ["terminal", "explorer"];
const SURFACE: Record<SlotId, { background: string; ink: string; bar: string }> = {
  terminal: { background: "#14161a", ink: "#e9e6df", bar: "#ffffff22" },
  explorer: { background: "#ffffff", ink: "#1d1c1a", bar: "#1d1c1a14" },
};
/** The clip starts once the window has settled. */
const CLIP_DELAY = Math.round(.8 * FPS);

function Placeholder({ slot }: { slot: SlotId }) {
  const surface = SURFACE[slot];
  return <div style={{ position: "absolute", inset: 0, background: surface.background, color: surface.ink, display: "grid", placeItems: "center", alignContent: "center", gap: 28 }}>
    {[.62, .86, .44, .74].map((width, i) => <div key={i} style={{ width: `${width * 70}%`, height: 22, borderRadius: 11, background: surface.bar, justifySelf: "start", marginLeft: "15%" }} />)}
    <div style={{ fontSize: 40, opacity: .6 }}>{demoScript.proof.slots[slot].placeholder}</div>
  </div>;
}

function Clip({ slot, present }: { slot: SlotId; present: boolean }): ReactNode {
  return <div style={{ position: "relative", height: "calc(100% - 40px)", background: SURFACE[slot].background }}>
    {present
      ? <Sequence from={CLIP_DELAY}><OffthreadVideo src={staticFile(CLIP_FILES[slot])} muted style={{ width: "100%", height: "100%", objectFit: "contain" }} /></Sequence>
      : <Placeholder slot={slot} />}
  </div>;
}

function Slot({ slot, present }: { slot: SlotId; present: boolean }) {
  const t = useShotTime();
  const s = demoScript.proof.slots[slot];
  return <AbsoluteFill style={{ background: "#f4f1ea" }}>
    <div style={{ position: "absolute", left: 96, top: 52, fontSize: 92, lineHeight: 1.02, letterSpacing: "-.045em" }}><KineticLine line={s.heading} at={.2} underlineAt={1} /></div>
    <ProductWindow t={t} title={s.windowTitle} side="right" browse overlay={<div style={{ position: "absolute", right: "2.4%", top: "38%", width: "19%", background: "white", borderRadius: 20, padding: "20px 22px", fontSize: 32, lineHeight: 1.25, boxShadow: "0 15px 31px -17px #0005", opacity: clamp(t, 1, 1.3), transform: `scale(${.85 + .15 * popIn(t, 1)})` }}>{s.caption}</div>}>
      <Clip slot={slot} present={present} />
    </ProductWindow>
  </AbsoluteFill>;
}

/** The terminal recording and the block-explorer page, each in the window frame; a missing clip shows its placeholder. */
export function Proof({ clips, run }: { clips: Clips; run: DemoRun }) {
  const proof = layout(run).sections.find((section) => section.id === "proof")!;
  return <>{SLOTS.map((slot, i) => {
    const from = beatToFrame(proof.startBeat + i * PROOF_SLOT_BEATS) - proof.from;
    const end = beatToFrame(proof.startBeat + (i + 1) * PROOF_SLOT_BEATS) - proof.from;
    return <Sequence key={slot} from={from} durationInFrames={end - from}><ShotTransition in={i === 0 ? "whip" : "pop"} out={i === 0 ? "whip" : "fade"} duration={PROOF_SLOT_BEATS / 2}><Slot slot={slot} present={clips[slot]} /></ShotTransition></Sequence>;
  })}</>;
}
