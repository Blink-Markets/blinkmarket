// The demo's sound: the introduction's own cues for the shots it reuses, and cues for the new
// sections that use only effects already in `public/sfx` (every effect is synthesised from `src/sound.ts`).
import { interpolate } from "remotion";
import { ROLES } from "../roles.ts";
import { shots } from "../script.ts";
import { CUES, musicVolume } from "../sound.ts";
import { CUT_BPM, shotStarts, timeScale } from "../time.ts";
import { ROLE_OF_KIND, type EventKind, type DemoRun } from "./run.ts";
import { FPS, OPENING_SHOTS, layout, liveSteps, rosterPopAt, PROOF_SLOT_BEATS, beatToFrame } from "./time.ts";

export type DemoCue = { frame: number; sound: string };

/** The effect each live step plays when its card appears. */
export const STEP_SOUND: Record<EventKind, string> = {
  created: "ding", opened: "pop-659", quote: "tick", fill: "coinUp", forecast: "pop-784", closed: "clock", proposal: "flag",
  challenge: "buzz", vote: "seal", round: "gavel", appeal: "flag", final: "gavel", redeemed: "success",
};

/** One pop per result tile, climbing the cast's pitches. */
const RESULT_POPS = [523, 587, 659, 698, 784, 880];
const baseToFrames = (seconds: number): number => Math.round(seconds * timeScale(CUT_BPM) * FPS);
const pitchOf = (role: string): number => ROLES.find((r) => r.id === role)!.pitch;

export function demoCues(run: DemoRun): DemoCue[] {
  const { sections } = layout(run);
  const at = (id: string) => sections.find((s) => s.id === id)!;
  const cues: DemoCue[] = [];
  const add = (frame: number, sound: string) => cues.push({ frame, sound });

  // Opening and ending: the introduction's cues, at the same offsets inside their shots.
  for (const cue of CUES) {
    const index = shots.findIndex((s) => s.id === cue.shot);
    if ((OPENING_SHOTS as readonly string[]).includes(cue.shot)) add(Math.round((shotStarts()[index]! + cue.at) * timeScale(CUT_BPM) * FPS), cue.sound);
    else if (cue.shot === "ending") add(at("ending").from + baseToFrames(cue.at), cue.sound);
  }

  const roster = at("roster");
  add(roster.from, "whoosh");
  run.agents.forEach((agent, i) => add(roster.from + baseToFrames(rosterPopAt(i)), `pop-${pitchOf(agent.roles[0]!)}`));

  const live = at("live");
  add(live.from, "whoosh");
  add(live.from + baseToFrames(.4), "pop-523");
  liveSteps(run).forEach((step, i) => {
    const event = run.events[i]!;
    add(step.from + baseToFrames(.1), `pop-${pitchOf(ROLE_OF_KIND[event.kind])}`);
    add(step.from + baseToFrames(.45), STEP_SOUND[event.kind]);
    if (event.tx !== undefined) add(step.from + baseToFrames(1.1), "tick");
  });
  const last = liveSteps(run).at(-1)!;
  add(last.from + last.durationInFrames + baseToFrames(.3), "chord");

  const proof = at("proof");
  for (const slot of [0, 1]) {
    const start = beatToFrame(proof.startBeat + slot * PROOF_SLOT_BEATS);
    add(start, "whoosh");
    add(start + baseToFrames(.6), "pop-523");
    add(start + baseToFrames(1.2), "scribble-0.3");
  }

  const result = at("result");
  add(result.from, "whoosh");
  RESULT_POPS.forEach((pitch, i) => add(result.from + baseToFrames(2.2 + i * .55), `pop-${pitch}`));
  add(result.from + baseToFrames(2.5), run.summary.invariantsPassed ? "success" : "buzz");
  return cues.sort((a, b) => a.frame - b.frame);
}

const RAMP = 12;
/** The music level before the track's gain, 0 to 1: the intro's envelope for the opening, then a level per section. */
export function demoMusicVolume(frame: number, run: DemoRun): number {
  const { sections, totalFrames } = layout(run);
  const opening = sections[0]!;
  if (frame < opening.durationInFrames) return musicVolume(frame / FPS / timeScale(CUT_BPM));
  const from = (id: string) => sections.find((s) => s.id === id)!.from;
  return interpolate(frame, [
    opening.durationInFrames, from("live"), from("live") + RAMP, from("proof"), from("proof") + RAMP,
    from("result"), from("result") + RAMP, from("ending"), totalFrames - 24, totalFrames,
  ], [1, 1, .8, .8, .5, .5, .9, .9, .9, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
}
