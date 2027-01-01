// Apart from time.ts, so that the timeline can be imported (by the tests) without Remotion.
import { useCurrentFrame, useVideoConfig } from "remotion";
import { CUT_BPM, timeScale } from "./time.ts";

/** Base seconds since the current <Sequence> started, so scenes animate on the animatic's timings. */
export function useShotTime(): number {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return frame / fps / timeScale(CUT_BPM);
}
