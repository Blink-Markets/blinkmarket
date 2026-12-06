import type { ComponentType } from "react";
import { Sequence } from "remotion";
import { GoesLive } from "../../scenes/GoesLive.tsx";
import { Hook } from "../../scenes/Hook.tsx";
import { Montage } from "../../scenes/Montage.tsx";
import { Trading } from "../../scenes/Trading.tsx";
import { shots, type ShotId } from "../../script.ts";
import { CUT_BPM, shotFrames } from "../../time.ts";
import { ShotTransition } from "../../ui/Transition.tsx";
import { FPS, OPENING_SHOTS } from "../time.ts";

const SCENES: Partial<Record<ShotId, ComponentType>> = { hook: Hook, montage: Montage, "goes-live": GoesLive, trading: Trading };

/** The introduction's first shots, with the introduction's own timing and transitions. */
export function Opening() {
  return <>{shotFrames(FPS, CUT_BPM).filter((f) => OPENING_SHOTS.includes(f.id)).map((f) => {
    const shot = shots.find((s) => s.id === f.id)!;
    const Scene = SCENES[f.id]!;
    return <Sequence key={f.id} from={f.from} durationInFrames={f.durationInFrames}><ShotTransition in={shot.in} out={shot.out} duration={shot.beats / 2}><Scene /></ShotTransition></Sequence>;
  })}</>;
}
