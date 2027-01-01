// Apart from inputs.ts, so that the inputs can be imported (by the tests) without Remotion.
import { staticFile, type CalculateMetadataFunction } from "remotion";
import { resolveDemoInputs, type DemoProps } from "./inputs.ts";
import { demoFrames } from "./time.ts";

export const calculateDemoMetadata: CalculateMetadataFunction<DemoProps> = async ({ props }) => {
  const inputs = await resolveDemoInputs(props, { fetch: (url, init) => fetch(url, init), url: staticFile });
  return { durationInFrames: demoFrames(inputs.run), props: { ...props, ...inputs } };
};
