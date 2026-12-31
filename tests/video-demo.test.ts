import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROLES } from "../video/src/roles.ts";
import { shots } from "../video/src/script.ts";
import { CUT_BPM, shotFrames, totalFrames } from "../video/src/time.ts";
import { CUES } from "../video/src/sound.ts";
import { parseRun, elapsedLabel, priceLabel, percentLabel, busdLabel, EVENT_KINDS, type DemoRun } from "../video/src/demo/run.ts";
import { OPENING_SHOTS, beatToFrame, layout, demoFrames, stepBeats, liveSteps, MUSIC_SEGMENT_BEATS, musicSegments } from "../video/src/demo/time.ts";
import { demoScript } from "../video/src/demo/script.ts";
import { demoCues, demoMusicVolume } from "../video/src/demo/sound.ts";
import { describeStep, fill, liveCopy, reachedPhase } from "../video/src/demo/text.ts";
import { resolveDemoInputs, CLIP_FILES, DEMO_RUN_FILE } from "../video/src/demo/inputs.ts";
import { assertShowcaseClean } from "./showcase-claims.ts";

const sampleText = readFileSync("video/src/demo/sample-run.json", "utf8");
const sample = (): DemoRun => parseRun(JSON.parse(sampleText));

test("the sample run is marked as sample data, uses only fake values and walks the whole lifecycle", () => {
  const run = sample();
  assert.equal(run.sample, true);
  assert.match(sampleText, /SAMPLE DATA/);
  // Fake by construction: every address is repeated digits, every hash is a recognisable pattern.
  for (const agent of run.agents) assert.match(agent.address, /^0x(0000|1111|2222|3333|4444|5555|6666|7777|8888|9999)…(0000|1111|2222|3333|4444|5555|6666|7777|8888|9999)$/);
  for (const event of run.events) if (event.tx !== undefined) assert.match(event.tx, /^0x(feed|dead)[0-9]{4}$/);
  assert.doesNotMatch(sampleText, /:\/\/|0x[0-9a-fA-F]{11,}/);
  const kinds = run.events.map((e) => e.kind);
  for (const kind of ["created", "opened", "quote", "fill", "forecast", "closed", "proposal", "final", "redeemed"] as const) assert.ok(kinds.includes(kind), kind);
  assert.deepEqual(kinds.slice(0, 2), ["created", "opened"]);
  assert.equal(kinds.at(-1), "redeemed");
  assert.ok(run.events.every((e, i) => i === 0 || e.t >= run.events[i - 1]!.t));
  assert.ok(run.agents.length >= 8 && new Set(run.agents.flatMap((a) => a.roles)).size >= 7);
  assert.equal(run.summary.invariantsPassed, true);
  assert.equal(run.summary.fills, run.events.filter((e) => e.kind === "fill").length);
});

test("parseRun refuses what is not safe or not a run", () => {
  const good = JSON.parse(sampleText);
  const bad = (mutate: (r: any) => void) => { const copy = structuredClone(good); mutate(copy); assert.throws(() => parseRun(copy), /INVALID_RUN/); };
  assert.doesNotThrow(() => parseRun(structuredClone(good)));
  bad((r) => { r.schema = "other"; });
  bad((r) => { r.agents[0].address = "0x" + "1".repeat(40); });
  bad((r) => { r.events[0].kind = "unknown"; });
  bad((r) => { r.events[1].t = r.events[0].t - 1; });
  bad((r) => { r.events[2].tx = "0x" + "a".repeat(64); });
  bad((r) => { r.agents[0].name = "https://host.example"; });
  bad((r) => { r.events[0].extra = "https://host.example/rpc"; });
  bad((r) => { r.agents[1].roles = ["nobody"]; });
  bad((r) => { r.summary.fills = "many"; });
  bad((r) => { r.events = []; });
  assert.throws(() => parseRun("nope"), /INVALID_RUN/);
});

test("labels format the run's figures", () => {
  assert.deepEqual([0, 9, 65, 3599, 3600].map(elapsedLabel), ["0:00", "0:09", "1:05", "59:59", "1:00:00"]);
  assert.deepEqual([6150, 6000, 5850, 100, 9999].map(priceLabel), ["0.615", "0.60", "0.585", "0.01", "0.9999"]);
  assert.deepEqual([7200, 5000, 4150].map(percentLabel), ["72%", "50%", "41.5%"]);
  assert.deepEqual(["10000000", "0", "1500000", "12345"].map(busdLabel), ["10.00", "0.00", "1.50", "0.01"]);
});

test("the opening is the first four intro shots, unchanged, and BlinkIntro still runs 1595 frames", () => {
  assert.deepEqual(OPENING_SHOTS, ["hook", "montage", "goes-live", "trading"]);
  assert.deepEqual(shots.slice(0, 4).map((s) => s.id), [...OPENING_SHOTS]);
  const frames = shotFrames(30, CUT_BPM);
  const lay = layout(sample());
  assert.equal(lay.sections[0]!.id, "opening");
  assert.equal(lay.sections[0]!.durationInFrames, frames[4]!.from);
  assert.equal(totalFrames(30, CUT_BPM), 1595);
  const seconds = lay.sections[0]!.durationInFrames / 30;
  assert.ok(seconds >= 20 && seconds <= 30, String(seconds));
  const root = readFileSync("video/src/Root.tsx", "utf8");
  assert.match(root, /<Composition id="BlinkIntro" component=\{Intro\} width=\{1920\} height=\{1080\} fps=\{FPS\} durationInFrames=\{totalFrames\(FPS, CUT_BPM\)\} \/>/);
});

test("the sections are contiguous, on the beat grid, and the sample runs two to two and a half minutes", () => {
  const lay = layout(sample());
  assert.deepEqual(lay.sections.map((s) => s.id), ["opening", "roster", "live", "proof", "result", "ending"]);
  lay.sections.forEach((s, i) => {
    assert.equal(s.from, beatToFrame(s.startBeat));
    assert.equal(s.from, i === 0 ? 0 : lay.sections[i - 1]!.from + lay.sections[i - 1]!.durationInFrames);
  });
  assert.equal(lay.sections.at(-1)!.beats, shots[8]!.beats);
  assert.equal(demoFrames(sample()), lay.totalFrames);
  assert.equal(lay.totalFrames, beatToFrame(lay.totalBeats));
  const seconds = lay.totalFrames / 30;
  assert.ok(seconds >= 120 && seconds <= 150, String(seconds));
});

test("the live run gives each event its own beat-timed step and shortens steps for long runs", () => {
  const run = sample();
  const steps = liveSteps(run);
  assert.equal(steps.length, run.events.length);
  steps.forEach((s, i) => { if (i > 0) assert.equal(s.from, steps[i - 1]!.from + steps[i - 1]!.durationInFrames); });
  const live = layout(run).sections.find((s) => s.id === "live")!;
  assert.ok(steps[0]!.from > live.from && steps.at(-1)!.from + steps.at(-1)!.durationInFrames < live.from + live.durationInFrames);
  assert.deepEqual([1, 12, 13, 16, 17, 24, 25, 36, 37, 80].map(stepBeats), [7, 7, 6, 6, 5, 5, 4, 4, 3, 3]);
  const long = { ...run, events: Array.from({ length: 40 }, (_, i) => ({ ...run.events[i % run.events.length]!, t: i })) };
  assert.ok(demoFrames(long) > demoFrames(run));
});

test("the composition is registered next to the intro with the sample's duration", () => {
  const root = readFileSync("video/src/Root.tsx", "utf8");
  assert.match(root, /<Composition id="BlinkDemo" component=\{Demo\} width=\{1920\} height=\{1080\} fps=\{FPS\}/);
  assert.match(root, /durationInFrames=\{demoFrames\(sampleRun\)\}/);
  assert.match(root, /calculateMetadata=\{calculateDemoMetadata\}/);
  assert.ok(demoFrames(sample()) > 3600);
});

test("the demo script strings are clean and complete, and the scenes draw no text of their own", () => {
  const text = JSON.stringify(demoScript);
  assertShowcaseClean(text, "video/src/demo/script.ts");
  assert.doesNotMatch(text, /\bsell/i);
  assert.doesNotMatch(text, /https?:|www\.|\.github\.io/);
  assert.equal(demoScript.roster.subtitle, "Each has its own wallet. No platform key.");
  for (const role of ROLES) assert.ok(demoScript.roster.roleNames[role.id], role.id);
  for (const kind of EVENT_KINDS) assert.ok(demoScript.live.steps[kind]?.action, kind);
  assert.equal(demoScript.live.phases.length, 7);
  // Every visible string is in the script: no JSX text and no string attribute with letters in a demo scene.
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(join(dir, e.name)) : /\.tsx$/.test(e.name) ? [join(dir, e.name)] : []);
  const scenes = files("video/src/demo");
  assert.ok(scenes.length >= 6);
  for (const file of scenes) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /<[A-Za-z][^<>{}=]*>\s*[A-Za-z][A-Za-z ,.!?'’:;-]{2,}\s*<\//, `${file}: JSX text`);
    assert.doesNotMatch(source, /\b(title|label|alt|placeholder|aria-label)="[^"{}]*[A-Za-z]{3,}/, `${file}: text attribute`);
  }
});

test("every demo sound cue uses a committed effect and falls inside the video", () => {
  const run = sample();
  const cues = demoCues(run);
  const known = new Set(CUES.map((c) => c.sound));
  assert.ok(cues.length > 40);
  const total = demoFrames(run);
  for (const cue of cues) {
    assert.ok(known.has(cue.sound), cue.sound);
    assert.ok(cue.frame >= 0 && cue.frame < total, `${cue.sound} ${cue.frame}`);
  }
  // The opening's cues are the intro's own, at the intro's frames.
  const intro = cues.filter((c) => c.frame < layout(run).sections[0]!.durationInFrames);
  assert.equal(intro.length, CUES.filter((c) => (OPENING_SHOTS as readonly string[]).includes(c.shot)).length);
  assert.ok(cues.some((c) => c.sound === "logo"));
});

test("the music loops whole 16-bar segments from the track's first beat and fades out at the end", () => {
  const run = sample();
  const total = demoFrames(run);
  assert.equal(MUSIC_SEGMENT_BEATS, 64);
  const segments = musicSegments(run);
  assert.equal(segments[0]!.from, 0);
  segments.forEach((s, i) => {
    assert.equal(s.from, beatToFrame(i * MUSIC_SEGMENT_BEATS));
    if (i < segments.length - 1) assert.equal(s.durationInFrames, segments[i + 1]!.from - s.from);
  });
  assert.equal(segments.at(-1)!.from + segments.at(-1)!.durationInFrames, total);
  // 64 beats at the cut tempo use 32.0 s of the 120 BPM source: inside the track's 64 s, after the 0.53 s lead-in.
  assert.ok(0.53 + (MUSIC_SEGMENT_BEATS * 0.5) <= 64);
  const level = (frame: number) => demoMusicVolume(frame, run);
  assert.equal(level(30), .5);
  assert.ok(level(total - 1) < .05);
  assert.ok(level(layout(run).sections[3]!.from + 60) < level(layout(run).sections[1]!.from + 200));
  for (let f = 0; f < total; f += 7) assert.ok(level(f) >= 0 && level(f) <= 1);
  // Each section has its level, reached on a straight ramp, and the last 24 frames fade to nothing.
  const [, , live, proof, result, ending] = layout(run).sections;
  for (const [frame, expected] of [
    [live!.from + 6, .9], [live!.from + 100, .8], [proof!.from + 6, .65], [proof!.from + 100, .5],
    [result!.from + 6, .7], [result!.from + 100, .9], [ending!.from, .9], [total - 12, .45], [total, 0], [total + 9, 0],
  ] as const) assert.ok(Math.abs(level(frame) - expected) < 1e-9, `${frame}: ${level(frame)} is not ${expected}`);
});

test("the inputs resolve a run file and the optional clips, and fall back to the sample", async () => {
  const run = sample();
  const calls: string[] = [];
  const respond = (map: Record<string, { ok: boolean; type: string; body?: unknown }>) => async (url: string, init?: { method?: string }) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    const hit = map[url];
    if (!hit) return { ok: false, headers: { get: () => null }, json: async () => { throw new Error("no"); } };
    return { ok: hit.ok, headers: { get: () => hit.type }, json: async () => hit.body };
  };
  const io = (map: Record<string, { ok: boolean; type: string; body?: unknown }>) => ({ fetch: respond(map) as never, url: (path: string) => `/static/${path}`, sample: run });
  const props = { runFile: DEMO_RUN_FILE, run, clips: { terminal: false, explorer: false } };
  // Nothing present: the sample and no clips.
  const none = await resolveDemoInputs(props, io({}));
  assert.deepEqual([none.run, none.clips], [run, { terminal: false, explorer: false }]);
  // A real run file and one clip.
  const real = { ...run, sample: false, summary: { ...run.summary, markets: 3 } };
  const some = await resolveDemoInputs(props, io({ [`/static/${DEMO_RUN_FILE}`]: { ok: true, type: "application/json", body: real }, [`/static/${CLIP_FILES.terminal}`]: { ok: true, type: "video/mp4" } }));
  assert.equal(some.run.sample, false);
  assert.equal(some.run.summary.markets, 3);
  assert.deepEqual(some.clips, { terminal: true, explorer: false });
  // A different run file from the input prop.
  const other = await resolveDemoInputs({ ...props, runFile: "demo/other.json" }, io({ "/static/demo/other.json": { ok: true, type: "application/json", body: real } }));
  assert.equal(other.run.sample, false);
  // A page that is not a video (a server's fallback page) is not a clip; a present but invalid run file is an error, not the sample.
  const html = await resolveDemoInputs(props, io({ [`/static/${CLIP_FILES.explorer}`]: { ok: true, type: "text/html" } }));
  assert.equal(html.clips.explorer, false);
  await assert.rejects(resolveDemoInputs(props, io({ [`/static/${DEMO_RUN_FILE}`]: { ok: true, type: "application/json", body: { schema: "x" } } })), /INVALID_RUN/);
  assert.ok(calls.some((c) => c.startsWith("HEAD ")));
  assert.deepEqual(CLIP_FILES, { terminal: "demo/terminal.mp4", explorer: "demo/explorer.mp4" });
});

test("each live step is described from the run's own figures", () => {
  const run = sample();
  assert.equal(fill("{a} and {b}", { a: 1, b: "x" }), "1 and x");
  const text = run.events.map((_, i) => describeStep(run, i));
  const kinds = run.events.map((e) => e.kind);
  const of = (kind: string, n = 0) => text[kinds.flatMap((k, i) => (k === kind ? [i] : []))[n]!]!;
  assert.deepEqual([of("created").action, of("created").figure, of("created").market, of("created").gap], ["Created the market", "30 pairs", "Market 1", "+0:06 later"]);
  assert.deepEqual([of("quote").figure, of("quote").more, of("quote", 1).more], ["YES at 0.615", "+1 more", undefined]);
  assert.deepEqual([of("fill").figure, of("fill").tx], ["10 YES at 0.60", "tx 0xfeed0001"]);
  assert.equal(of("forecast").figure, "72% YES");
  assert.deepEqual([of("closed").actor, of("closed").figure, of("closed").gap], ["The clock", undefined, "+2:08 later"]);
  assert.equal(of("proposal").figure, "YES");
  assert.deepEqual([of("final").actor, of("final").figure], ["keeper-1", "no challenge"]);
  assert.deepEqual([of("redeemed").figure, of("redeemed").tx], ["10.00 bUSD", "tx 0xdead0003"]);
  // A step missing a figure the template needs shows its action alone.
  const bare = { ...run, events: [{ kind: "fill" as const, agent: "trader-1", t: 5 }] };
  assert.deepEqual(describeStep(bare, 0).figure, undefined);
});

test("the live copy claims a payout only when the run has a redemption, and counts the markets", () => {
  const run = sample();
  const paid = liveCopy(run);
  assert.equal(paid.intro, "One question, from creation to payout.");
  assert.match(paid.outro, /start to payout\.$/);
  assert.equal(paid.phases.at(-1), "Paid out");
  assert.equal(reachedPhase(run, run.events.length), 6);

  // A run that ends at the final step: no payout in the words, no "Paid out" on the rail.
  const unpaid: DemoRun = { ...run, events: run.events.filter((e) => e.kind !== "redeemed") };
  const copy = liveCopy(unpaid);
  assert.doesNotMatch(JSON.stringify(copy), /payout|paid/i);
  assert.equal(copy.intro, "One question, from start to finish.");
  assert.match(copy.outro, /of real time, start to finish\.$/);
  assert.equal(copy.phases.length, 6);
  assert.equal(reachedPhase(unpaid, unpaid.events.length), copy.phases.length - 1);
  assert.equal(reachedPhase(unpaid, -1), -1);

  // Two markets: the count, never "One question".
  const last = run.events.at(-1)!.t;
  const two: DemoRun = { ...run, events: [...run.events, { kind: "created", agent: "creator-1", t: last + 5, market: "2", pairs: "10" }] };
  assert.equal(liveCopy(two).intro, "2 questions, from creation to payout.");
  assert.doesNotMatch(liveCopy({ ...two, events: two.events.filter((e) => e.kind !== "redeemed") }).intro, /One question|payout/);
  assert.equal(liveCopy({ ...two, events: two.events.filter((e) => e.kind !== "redeemed") }).intro, "2 questions, from start to finish.");
});
