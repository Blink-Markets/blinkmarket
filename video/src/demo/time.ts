// The demo's timeline. Everything is counted in beats of the introduction's grid (one beat is half a
// base second; the cut plays at CUT_BPM), so a demo section lands on the same beats as the intro's
// shots, and the scenes can keep animating in base seconds through `useShotTime`.
import { shots, type ShotId } from "../script.ts";
import { CUT_BPM, timeScale } from "../time.ts";
import type { DemoRun } from "./run.ts";

export const FPS = 30;

/** The introduction's first four shots, played as they are. */
export const OPENING_SHOTS: readonly ShotId[] = ["hook", "montage", "goes-live", "trading"];
export const ROSTER_BEATS = 36;
export const LIVE_INTRO_BEATS = 4;
export const LIVE_OUTRO_BEATS = 4;
/** Each of the two proof slots: a heading, then the clip (or its placeholder) in a window. */
export const PROOF_SLOT_BEATS = 26;
export const RESULT_BEATS = 32;
/** One music segment: 16 bars of four beats, taken from the track's first beat. */
export const MUSIC_SEGMENT_BEATS = 64;

/** Base second, inside the roster section, at which the i-th agent pops in. */
export const rosterPopAt = (index: number): number => 2.4 + 0.6 * index;

export type SectionId = "opening" | "roster" | "live" | "proof" | "result" | "ending";
export type Section = { id: SectionId; startBeat: number; beats: number; from: number; durationInFrames: number };

export const beatToFrame = (beat: number): number => Math.round(beat * 0.5 * timeScale(CUT_BPM) * FPS);

const shotBeats = (id: ShotId): number => shots.find((s) => s.id === id)!.beats;

/** Beats per live step: fewer for a run with many events, so a long run still fits. */
export function stepBeats(events: number): number {
  return events <= 12 ? 7 : events <= 16 ? 6 : events <= 24 ? 5 : events <= 36 ? 4 : 3;
}

export function layout(run: DemoRun): { sections: Section[]; totalBeats: number; totalFrames: number } {
  const beats: [SectionId, number][] = [
    ["opening", OPENING_SHOTS.reduce((sum, id) => sum + shotBeats(id), 0)],
    ["roster", ROSTER_BEATS],
    ["live", LIVE_INTRO_BEATS + run.events.length * stepBeats(run.events.length) + LIVE_OUTRO_BEATS],
    ["proof", 2 * PROOF_SLOT_BEATS],
    ["result", RESULT_BEATS],
    ["ending", shotBeats("ending")],
  ];
  let start = 0;
  const sections = beats.map(([id, count]): Section => {
    const section = { id, startBeat: start, beats: count, from: beatToFrame(start), durationInFrames: beatToFrame(start + count) - beatToFrame(start) };
    start += count;
    return section;
  });
  return { sections, totalBeats: start, totalFrames: beatToFrame(start) };
}

export const demoFrames = (run: DemoRun): number => layout(run).totalFrames;

/** Each live event's step, in absolute frames. */
export function liveSteps(run: DemoRun): { index: number; from: number; durationInFrames: number }[] {
  const live = layout(run).sections.find((s) => s.id === "live")!;
  const per = stepBeats(run.events.length);
  return run.events.map((_, index) => {
    const start = live.startBeat + LIVE_INTRO_BEATS + index * per;
    return { index, from: beatToFrame(start), durationInFrames: beatToFrame(start + per) - beatToFrame(start) };
  });
}

/** The music as whole segments laid end to end; the last one is cut where the video ends. */
export function musicSegments(run: DemoRun): { from: number; durationInFrames: number }[] {
  const { totalBeats, totalFrames } = layout(run);
  return Array.from({ length: Math.ceil(totalBeats / MUSIC_SEGMENT_BEATS) }, (_, i) => {
    const from = beatToFrame(i * MUSIC_SEGMENT_BEATS);
    const end = (i + 1) * MUSIC_SEGMENT_BEATS >= totalBeats ? totalFrames : beatToFrame((i + 1) * MUSIC_SEGMENT_BEATS);
    return { from, durationInFrames: end - from };
  });
}
