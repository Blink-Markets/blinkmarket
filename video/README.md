# Introduction video

This Remotion project renders two compositions: `BlinkIntro`, the product introduction (a one-minute animation of minimalist role characters on a beat grid, with music and sound effects), and `BlinkDemo`, the competition demo (see Demo video below). The website and services do not depend on it. The Remotion Free License applies to an individual or a for-profit organisation with up to 3 employees (user decision 2026-10-29): https://github.com/remotion-dev/remotion/blob/main/LICENSE.md (checked 2026-10-29).

Every on-screen string lives in `src/script.ts`; scenes take their text from it. The shot timing is on a 120 BPM grid (`src/time.ts`).

## Set up

The video is made only now and then, so the repository does not carry its dependencies: `video/` is outside the pnpm workspace, and whoever makes a video installs them then. `package.json` here holds the direct dependencies at exact versions. There is no lockfile, so what they bring may differ between installs.

To preview, or to typecheck, install in `video/`. Keep `--ignore-workspace`: without it pnpm acts on the repository instead.

```sh
cd video
pnpm install --ignore-workspace --config.strictDepBuilds=false   # leaves esbuild's install script unrun
pnpm --ignore-workspace typecheck
pnpm --ignore-workspace exec remotion studio src/index.ts
```

The checks of the repository run without these dependencies. The root typecheck reads only the modules that the unit tests import, and those import nothing of Remotion or React; nothing checks the types of the `.tsx` files or of the other modules, so run `typecheck` here after changing them. `pnpm video:sfx` (from the root) needs no install here.

## Render

Render with `scripts/video-docker.sh`, which runs a command in `video/` inside a container and writes to `tmp/video/` (mounted at `/out`):

```sh
scripts/video-docker.sh 'pnpm exec remotion still src/index.ts BlinkIntro /out/frame.png --frame=60'
scripts/video-docker.sh 'pnpm exec remotion render src/index.ts BlinkIntro /out/blink-intro.mp4'
```

Remotion's browser needs glibc 2.31 or newer and libgbm, so the script renders in a pinned Debian bookworm (glibc 2.36) container (`node:22.23.1-bookworm-slim`), whatever the host with Docker is. It copies `video/` in and installs there, so the host's `node_modules` stays untouched. A named volume, `blink-video-pnpm-store`, holds the pnpm store, so repeat runs reuse downloads. Renders need the network: they fetch the Geist font from fonts.gstatic.com, and Chrome Headless Shell downloads on every run because the container is removed after each run. The files in `tmp/video/` are written by the container, so they are root-owned in a user-owned directory; `rm` still works.

Remotion 4.0.536's renderer sends a usage event only when a license key is set (`@remotion/renderer/dist/render-media.js`); this project sets none. Stills and renders make no update check. The interactive Studio asks registry.npmjs.org for the latest Remotion version (`@remotion/studio-server/dist/get-latest-remotion-version.js`) and fetches known bugs; 4.0.536 has no setting to turn this off, so do not run the Studio where that request is unwanted.

The render settings are H.264 at CRF 30, with AAC audio. The target is 8 MB, with 15 MB as the hard cap.

## Progress

The video has its score and sound effects.

## Music

- Track: "Low and High Percussion Loop Groove with Kalimba at 120bpm" by bassimat, https://freesound.org/people/bassimat/sounds/854314/
- Licence: CC0 1.0, https://creativecommons.org/publicdomain/zero/1.0/ (read on the sound's page, checked 2026-11-01). Attribution is not required; it is credited here anyway.
- File: `public/music/bassimat-854314-kalimba-groove.mp3`, committed under CC0. It is Freesound's HQ preview MP3 (64.0 s, 1.5 MB), because the original WAV needs a Freesound login and the preview is good enough for an AAC bed. SHA-256: `ccb5ad5848bbd3a9abb676d96614475c288c4cf1aacc919a7d8537ac26c4864c`.
- Timing: `bpm: 120`, `firstBeatSeconds: 0.53`, `speed: 1.1`. The music plays at 1.1x (`playbackRate`, ffmpeg `atempo`, pitch kept), so the cut runs at 132 BPM (`CUT_BPM` in `src/time.ts`): 1595 frames, about 53.2 s. `startFrom` stays in source frames: the renderer trims after `atempo` at `startFrom / fps / playbackRate` (`@remotion/renderer/dist/seamless-aac-trim.js`), which is source time 0.53 s, so the track's first beat lands on frame 0. A librosa beat fit (start_bpm 120) gave 119.998 BPM, grid phase 0.529 s, residual sd 6.9 ms, confirming the source is 120 BPM and needs no correction beyond the requested 1.1x speed. The cut is 58.5 base seconds on the 120 BPM grid, or about 53.2 s of playback; after the trim and speed change, about (64 − 0.53) / 1.1 ≈ 57.7 s of music is available, more than 53.2 s.
- Level: `gain: 0.30`, under the volume envelope in `src/sound.ts`, with the effects at volume 1. The two were raised together by about 5 dB (from 0.17 and 0.56, the animatic's browser-preview attenuation) so the web mix is not too quiet, keeping their ratio.

## Demo video

`BlinkDemo` is a second composition in this project: the competition demo, about 2 minutes 6 seconds with the sample run (1920x1080, 30 fps). It uses the introduction's style and grid and leaves `BlinkIntro` untouched. Its sections, in order:

1. Opening: the introduction's first four shots (hook, job montage, one question goes live, forecast and trade), played as they are, about 25 s.
2. Roster: the run's agents with their role characters and shortened wallets, "Each has its own wallet. No platform key."
3. Live run: one beat-timed step per event of the run (created, opened, quotes, fills, forecast, close, proposal, finalisation, redemption, plus challenge, vote, round and appeal steps when a run has them). Each step shows the agent, the action, the figure and a short transaction hash. The real run time is compressed onto the beat grid; a small counter shows the real elapsed time. The rail ends at "Paid out", and the copy says "payout", only when the run has a redemption step; otherwise it says "start to finish". With more than one market, the opening line shows the market count.
4. Proof: two slots for screen clips in the introduction's window frame, a terminal recording and a block-explorer page.
5. Result: the run's checks (invariants, markets, fills, agents, transactions, run time) from the fleet's summary.
6. Ending: the introduction's ending shot.

Every on-screen string of the new sections is in `src/demo/script.ts`; the opening and ending take theirs from `src/script.ts`. The length follows the run: a step takes 7 beats up to 12 events, then fewer (`stepBeats` in `src/demo/time.ts`), and the composition computes its duration from the run file.

### Capture a run

Run the agent fleet against the local platform until it has written its `run/` directory (`run/logs/*.jsonl`, one JSON event per line per agent, and `run/summary.json`, the report and invariants written on exit), then convert that directory:

```sh
node --import tsx video/scripts/demo-capture.ts <fleet>/run
```

This writes `video/public/demo/run.json`; `--out <file>` writes elsewhere. The converter reads a whitelist of event names and fields only (the mapping is in the script's header), orders the steps by time, and shortens addresses to `0x1234…abcd` and hashes to ten characters. That whitelist and the shortening are what keep secrets out of the output; the secret scan is a backstop only. The scan refuses a run whose logs contain a secret (exit 1, `SECRET_IN_LOGS`, naming the file and line but never the value). Give it the secrets the fleet used so that a literal match is caught too: it reads the environment variables named by `--secret-env` (default `BLINK_FLEET_MNEMONIC,BLINK_FLEET_FUNDER_KEY,BLINK_FLEET_RPC_URL`), and prints a warning when none of them is set.

Only agents named in the summary's roster (`summary.agents[].name`) appear; a line from any other agent is skipped and counted like a malformed line. The fleet appends to `logs/*.jsonl`, so a reused run directory holds several runs: the converter refuses (exit 1, `APPENDED_LOGS`, no output) when an agent has more than one `started` event, when two consecutive events are more than 15 minutes apart, or when events fall outside the summary's `startedAt` and `stoppedAt`. `--since <ISO time>` drops lines before that time, to pick the last run out of appended logs. `--max-gap <minutes>` (a positive number, default 15) raises the gap limit: a real testnet run has quiet stretches of an hour or more (the commit, reveal and challenge windows are 3600 s on Base Sepolia), so pass for example `--max-gap 90` for one; the refusal message names both `--since` and `--max-gap`. The window check runs only when the summary has both `startedAt` and `stoppedAt`; the fleet's summary currently records only `stoppedAt`, so for its runs the check does not apply. A flag with a missing or invalid value (`--since`, `--max-gap`, `--out`, `--secret-env`) exits 1. The runtime logs no event when a market closes, so the converter derives one `closed` step at the first proposal and marks it as derived. A malformed line is skipped and counted in the output message.

`run.json` and the clips below are real-run material and are git-ignored (`video/public/demo/.gitignore`); only the invented `src/demo/sample-run.json` is committed. Without a `run.json`, the composition draws the sample and tags every data section `SAMPLE DATA`, so a sample render cannot be mistaken for a real one. A `run.json` that is present but invalid stops the render. To use another file under `public/`, pass `--props='{"runFile":"demo/other.json"}'`.

### Add the clips

Both are optional. When a file is absent its slot shows a still placeholder frame, so the render never fails.

| File | Content |
| --- | --- |
| `video/public/demo/terminal.mp4` | A recording of the fleet's terminal output (the demo timeline or the run's logs) |
| `video/public/demo/explorer.mp4` | A recording of the same transactions on a block explorer page |

Format: H.264 in an MP4, no sound needed (it is muted), 30 fps, a 16:9 or wider frame (the clip is fitted inside the window without cropping, on a dark background for the terminal and a white one for the explorer). Length: 11 to 12 seconds each. A slot is 26 beats (11.8 s); the clip starts 0.8 s in and plays to the end of the slot, a longer clip is cut, and a shorter clip holds its last frame (checked with a 3.3 s clip). The window shows only the clip, so record the page without browser chrome of its own.

### Preview and render

```sh
(cd video && pnpm --ignore-workspace exec remotion studio src/index.ts)   # after the install above; choose BlinkDemo
scripts/video-docker.sh 'pnpm exec remotion still src/index.ts BlinkDemo /out/demo-live.png --frame=1740'
scripts/video-docker.sh 'pnpm exec remotion render src/index.ts BlinkDemo /out/blink-demo.mp4'
```

The container copies `video/` in, including the untracked `public/demo/` files, so a captured run and clips are rendered too. Render outputs go to `tmp/video/` and are not committed.

### Demo music

The demo is longer than the track, so the music loops. The same CC0 track (see Music above, no new asset) is laid end to end in whole 16-bar segments (`MUSIC_SEGMENT_BEATS` = 64 beats, `musicSegments` in `src/demo/time.ts`). Each segment starts at the track's first beat (0.53 s) and plays 32.0 s of the 120 BPM source at 1.1x, so a segment is a whole number of bars and the beat grid holds through every seam, which a loop of the whole file would not (its length is not a bar multiple once the 0.53 s lead-in is skipped). The last segment is cut where the video ends. The level follows `demoMusicVolume` in `src/demo/sound.ts`: the introduction's envelope for the opening, then a level per section, and a fade out at the end. The effects reuse the existing files in `public/sfx`.
