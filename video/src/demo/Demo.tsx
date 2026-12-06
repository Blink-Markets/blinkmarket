import { AbsoluteFill, Html5Audio, Sequence, staticFile, useVideoConfig } from "remotion";
import { FONT_FAMILY } from "../fonts.ts";
import { Ending } from "../scenes/Ending.tsx";
import { music, shots } from "../script.ts";
import { ShotTransition } from "../ui/Transition.tsx";
import type { DemoProps } from "./inputs.ts";
import { Opening } from "./scenes/Opening.tsx";
import { LiveRun } from "./scenes/LiveRun.tsx";
import { Proof } from "./scenes/Proof.tsx";
import { Result } from "./scenes/Result.tsx";
import { Roster } from "./scenes/Roster.tsx";
import { demoCues, demoMusicVolume } from "./sound.ts";
import { layout, musicSegments } from "./time.ts";

/** The demo video: the introduction's opening, the run's roster, the live run, the proof clips, the result and the introduction's ending. */
export function Demo({ run, clips }: DemoProps) {
  const { fps } = useVideoConfig();
  const { sections } = layout(run);
  const at = (id: string) => sections.find((s) => s.id === id)!;
  const frame = (id: string) => ({ from: at(id).from, durationInFrames: at(id).durationInFrames });
  const ending = shots.find((s) => s.id === "ending")!;
  return (
    <AbsoluteFill style={{ fontFamily: FONT_FAMILY, color: "#1d1c1a", fontWeight: 600, background: "#f4f1ea" }}>
      {demoCues(run).map((cue, i) => <Sequence key={i} from={cue.frame}><Html5Audio src={staticFile(`sfx/${cue.sound}.wav`)} volume={1} /></Sequence>)}
      {music && musicSegments(run).map((segment, i) => <Sequence key={i} from={segment.from} durationInFrames={segment.durationInFrames}><Html5Audio src={staticFile(music!.file)} startFrom={Math.round(music!.firstBeatSeconds * fps)} playbackRate={music!.speed} volume={(f) => demoMusicVolume(segment.from + f, run) * music!.gain} /></Sequence>)}
      <Sequence {...frame("opening")}><Opening /></Sequence>
      <Sequence {...frame("roster")}><ShotTransition in="whip" out="whip" duration={at("roster").beats / 2}><Roster run={run} /></ShotTransition></Sequence>
      <Sequence {...frame("live")}><ShotTransition in="whip" out="zoom" duration={at("live").beats / 2}><LiveRun run={run} /></ShotTransition></Sequence>
      <Sequence {...frame("proof")}><Proof run={run} clips={clips} /></Sequence>
      <Sequence {...frame("result")}><ShotTransition in="zoom" out="whip" duration={at("result").beats / 2}><Result run={run} /></ShotTransition></Sequence>
      <Sequence {...frame("ending")}><ShotTransition in={ending.in} out={ending.out} duration={ending.beats / 2}><Ending /></ShotTransition></Sequence>
    </AbsoluteFill>
  );
}
