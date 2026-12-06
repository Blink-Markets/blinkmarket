// What the demo composition reads at render time: the run file and the optional screen clips.
//
// Both live under `video/public/demo/`. A missing run file means the committed sample; a run file
// that is present but invalid stops the render, because rendering the sample while the real run is
// broken would go unnoticed. A missing clip only means its slot shows the placeholder frame.
import { staticFile, type CalculateMetadataFunction } from "remotion";
import { parseRun, type DemoRun } from "./run.ts";
import { demoFrames } from "./time.ts";

/** The default run file, relative to `video/public/`; the `runFile` input prop picks another. */
export const DEMO_RUN_FILE = "demo/run.json";
export const CLIP_FILES = { terminal: "demo/terminal.mp4", explorer: "demo/explorer.mp4" } as const;

export type Clips = { terminal: boolean; explorer: boolean };
export type DemoProps = { runFile: string; run: DemoRun; clips: Clips };

type Reply = { ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown> };
export type InputsIo = { fetch: (url: string, init?: { method?: string }) => Promise<Reply>; url: (path: string) => string };

async function ask(io: InputsIo, path: string, method: "GET" | "HEAD", type: string): Promise<Reply | null> {
  try {
    const reply = await io.fetch(io.url(path), { method });
    // A dev server may answer a missing file with its own page: only the right media type counts.
    return reply.ok && (reply.headers.get("content-type") ?? "").includes(type) ? reply : null;
  } catch {
    return null;
  }
}

/** The run and the clips for the given props; `props.run` (the sample by default) stands in for a missing run file. */
export async function resolveDemoInputs(props: DemoProps, io: InputsIo): Promise<{ run: DemoRun; clips: Clips }> {
  const file = await ask(io, props.runFile, "GET", "json");
  const run = file ? parseRun(await file.json()) : props.run;
  return {
    run,
    clips: {
      terminal: (await ask(io, CLIP_FILES.terminal, "HEAD", "video/")) !== null,
      explorer: (await ask(io, CLIP_FILES.explorer, "HEAD", "video/")) !== null,
    },
  };
}

export const calculateDemoMetadata: CalculateMetadataFunction<DemoProps> = async ({ props }) => {
  const inputs = await resolveDemoInputs(props, { fetch: (url, init) => fetch(url, init), url: staticFile });
  return { durationInFrames: demoFrames(inputs.run), props: { ...props, ...inputs } };
};
