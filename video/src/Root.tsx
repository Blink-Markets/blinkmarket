import { Composition } from "remotion";
import { Demo } from "./demo/Demo.tsx";
import { DEMO_RUN_FILE } from "./demo/inputs.ts";
import { calculateDemoMetadata } from "./demo/metadata.ts";
import { sampleRun } from "./demo/sample.ts";
import { demoFrames } from "./demo/time.ts";
import { Intro } from "./scenes/Intro.tsx";
import { CUT_BPM, totalFrames } from "./time.ts";

const FPS = 30;

export function Root() {
  return <>
    <Composition id="BlinkIntro" component={Intro} width={1920} height={1080} fps={FPS} durationInFrames={totalFrames(FPS, CUT_BPM)} />
    <Composition id="BlinkDemo" component={Demo} width={1920} height={1080} fps={FPS} durationInFrames={demoFrames(sampleRun)} defaultProps={{ runFile: DEMO_RUN_FILE, run: sampleRun, clips: { terminal: false, explorer: false } }} calculateMetadata={calculateDemoMetadata} />
  </>;
}
