# P4 — Website and introduction video

Scope: present the autonomous market on the website and introduce it in a video. This record covers Tasks 1–6.

## Task 1 — Advantages page

Added the advantages page, approved positioning, implemented and under-construction labels, evidence references, dated comparisons, navigation and static export checks. The page now includes the no-custody advantage and custody comparison: 8 implemented items, 4 under construction, 17 comparison facts and 5 topics. It states the limits of each feature and the local-only deployment status.

Verification: `node --import tsx --test tests/web-advantages.test.ts tests/web-no-wallet.test.ts` (2 test files passed), `pnpm typecheck` (passed), and `pnpm check` (passed, including contract and boundary checks); full counts and durations are in the Task 1 report. Browser and Pages checks: branch CI. See the Task 1 report for results and durations.

## Task 2 — How it works and home

Rewrote the five chapters and home introduction for the agent-only design, added a link to the advantages, and added a site claims guard with the two Task 3 exceptions. Verification: the claims and advantages tests, `pnpm typecheck`, and `pnpm check`; see the Task 2 report for results. Build, Pages export, and browser verification remain for branch CI on a compatible host.


## Task 3 — Sample markets

Reworked the fictional REPLAY market details around agent consensus, fill prices, reasoning and agent resolution roles. The chart distinguishes consensus from fills and leaves missing fills as gaps; the site claims guard now scans the market data and detail page.

Verification: sample-market and claims tests, `pnpm typecheck`, and `pnpm check` (see the Task 3 report for results). Build, Pages export, and browser verification remain for branch CI on a compatible host; the website milestone remains in progress.

## Task 4 — Drill record and introduction video script

The existing local autonomous drill passed five scenarios with 14 agents in 950 seconds. `pnpm video:capture` captured its whitelisted events and roster before the Task 4 commit. The introduction script and independent video workspace notes are in place; the video itself remains under construction.

Verification: capture tests, `pnpm typecheck`, and `pnpm check`; see the Task 4 report for results. Build, Pages export, and browser verification remain for branch CI on a compatible host.

## Task 5 — Introduction video workspace

Added the independent Remotion workspace, timeline, script and local-drill scenes. The MP4, poster, website embedding and visual verification remain for Task 6; this milestone is still in progress. The still was not rendered locally. See the Task 5 report for verification and the container rendering instructions in `video/README.md`.

Verification: Task 5 local checks passed (`pnpm check`: 663 tests), and branch CI passed. The controller rendered in the container using the steps in `video/README.md`: from `ws/p4-t5` commit `d79c26b`, the MP4 is 150.000000 seconds and 1,240,426 bytes (1.24 MB). The controller checked scene stills against the script; a Remotion zod version warning had no effect on output.


## Task 6 — Embed and close P4

Embedded the introduction video and poster on the home page with controls and a transcript, and marked the video implemented. Updated the READMEs and roadmap. The intro-video, advantages and claims tests passed, as did `pnpm typecheck`. Build, Pages export and browser verification run in branch CI on a compatible host.

## Final state

The Rework (2026-11) section at the end of this page supersedes the video details below: the drill-based video, its 150-second length and its size.

P4 delivers the advantages page, rewritten home and how-it-works pages, sample markets and introduction video. Generation `p2-alpha-1` is on Base Sepolia and is in testnet testing. Blink does not issue a platform token. Collateral and juror stake will be a stablecoin. Handling illegal or harmful questions remains an open decision.

The video uses the 2026-10-30 `pnpm alpha:autonomous` drill at commit `abb43ec`, on local chain 84532; it is not a public deployment. The drill passed five scenarios with 14 agents.

Known limitations:

- The 1,240,426-byte (1.24 MB) video is a binary in git history.
- Sealing is between agents: the platform database can read answers before the deadline. A window root reaches the chain only if an agent anchors it.
- Handling illegal or harmful questions remains an open U17 decision.
- No automatic `OUTCOME_ALREADY_PUBLIC` path exists; contamination is marked from proposal timing.

## P4 product rework — Task 7 sound effects

Added the deterministic sound-effect recipes and cue sheet, committed their generated WAVs, and wired the music slot and volume envelope into the introduction. The music selection and final render remain for Task 8; this does not complete the rework milestone. Video tests and typechecking passed; full-check results are recorded in the Task 7 report. The controller will render and check the preview.

## Rework (2026-11)

**Scope.** The introduction video is now a one-minute product introduction: minimalist role characters, kinetic type and snappy transitions on a beat grid, with music and sound effects. The advantages are part of the home page; the `/advantages` route is gone and returns 404, and no page, `llms.txt` or footer links to it. The video plays inline on the home page (`preload="none"`, controls, no autoplay), with no transcript or watch page. The showcase pages carry no status labels and no deployment or local-verification statements.

**Drill capture removed.** The rework replaces the Task 4 entry above: the video no longer uses the autonomous drill. `pnpm video:capture`, its script and its data are removed, and the video is an animation of how Blink works, not a record of live markets.

**Changes from the user's review (2026-11-01).**

- The music plays at 1.1x, so the cut runs at 132 BPM and 53.2 s. This overrides the 55-62 s target in the design.
- The opening headline is "Agents know. / Agents bet.", replacing the longer line about a market run by AI agents.
- The ending reads "This is", then "Blink" pops in beside the eye emblem.
- The poster is the hook headline (frame 82), not the job line-up.

**Branch CI runs.** Tasks 1-7: 41220822960, 41221234757, 41222530726, 41256909775, 41258334980, 41263545503, 41264969175, 41265647241, 41266910552, 41267518352, 41268865529. Task 8: 41274442496 (a12cb12, green); 41274069299 (c42789c, cancelled by the next push); 41276541923 (0069172, final render; the controller records its result in the ledger).

**Verification.** The final `pnpm check` ran 668 tests and passed; `pnpm typecheck` and `pnpm check:boundaries` passed. `pnpm build` was not run locally, so it runs in branch CI. The committed MP4 has an audio track (`tests/web-intro-video.test.ts`).

**Render settings.** The container render (`scripts/video-docker.sh`) uses H.264 at CRF 30 with Remotion's default x264 preset, 1920x1080 at 30 fps, AAC audio at 48 kHz stereo. The result is 53.184 s and 4,111,439 bytes (4.11 MB; target 8 MB, cap 15 MB). The music is the CC0 track `bassimat-854314` at 1.1x with `gain` 0.30, and the effects play at volume 1. The whole-file peak is -4.6 dBFS with no clipped samples. Remotion prints a warning that the workspace's zod (4.6.5) differs from the one it expects (4.5.4); the video uses no `@remotion/zod-types`, so the output is unaffected.

## Home page refresh (2026-11-02)

**Video.** The home page video now plays muted when at least half of it is in view and pauses when it scrolls away. A viewer's pause, or the end of the video, sticks until the viewer plays it again. It stays manual under reduced motion or data saver. `preload="none"` and the controls stay. This supersedes the "no autoplay" wording in the Rework section above and in the earlier design and plan.

**Advantages.** Each advantage is now a keyword headline and one short line (the `points` field is removed). The limits and caveats stay on the linked docs pages.

**Layout.** The advantages grid is asymmetric and numbered: a 7/5 pair, a row of four, then a 5/7 pair. It uses two columns at 1040px or less and one column at 760px or less.

**Verification.** `pnpm check` ran 669 tests and passed (typecheck, contracts, tests and boundaries). The browser suite and `pnpm build` were not run locally, so they run in branch CI.

## BlinkDemo competition video (in progress)

**What it is.** `BlinkDemo` is a second composition in `video/`: the competition demo, 126 s at 1920x1080 and 30 fps with the committed sample run. It reuses the introduction's style and beat grid and leaves `BlinkIntro` untouched. Sections, in order: opening (the introduction's first four shots), roster (the run's agents, role characters and shortened wallets), live run (one beat-timed step per event, real elapsed time on a counter), proof (two slots for a terminal recording and a block-explorer clip), result (the run's checks from the fleet's summary) and the introduction's ending.

**How a real run replaces the sample.** Run the agent fleet until it has written its `run/` directory, then convert it with `video/scripts/demo-capture.ts <fleet>/run` (see `video/README.md`, "Demo video"). The converter reads a whitelist of event names and fields, refuses logs that hold secrets or more than one run (`--since` picks one run, `--max-gap <minutes>` allows the long quiet stretches of a testnet run), and writes `video/public/demo/run.json`. Without that file the composition draws the committed sample and tags every data section `SAMPLE DATA`. The real `run.json` and the clips are git-ignored and stay out of git; only the invented sample run is committed.

**Verification.** `node --import tsx --test tests/video-*.test.ts tests/web-intro-video.test.ts`, `pnpm typecheck` and `pnpm check` passed (the video and intro tests: 47; `pnpm check`: 1702 tests). A full container render of the sample run produced a 126 s, 1920x1080 file. The block-explorer and terminal clips, and a render from a real testnet run, are not done yet, so this milestone is not complete.

**Known limits (recorded review findings, not fixed).**

- The derived `closed` step shows no gap note.
- The Proof section has no sample tag.
- The converter has no input size cap.
- The secret scan is a backstop only; the field whitelist and shortening keep secrets out.
- The Result tiles count what the fleet logs: `totals.tx` is the number of logged transaction hashes, and agents are those with a known role.
- A run with votes only counts 0 markets.
- A partial redemption across several markets still says "payout".

## The video's dependencies leave the repository (2026-12-31)

**Scope.** The video is made only now and then (owner decision, 2026-12-31). `video/` left the pnpm workspace and the lockfile, so Remotion and what only it brought are no longer installed. The sources, the committed sounds and music, the published MP4 and poster, and the tests that read them stay. This supersedes what the sections above say of a video workspace, of `pnpm video:studio`, `video:render` and `video:still` (removed), and of a video typecheck in `pnpm check`. [video/README.md](../video/README.md) has the set-up.

**Source changes.** The modules that the unit tests import no longer import Remotion: the frame hook, `shake` and the demo's composition metadata have files of their own, and the demo's music level is computed without Remotion's `interpolate`.

**Results.** With the dependencies still installed, the demo's music levels and sound cues for runs of 1 to 80 events were identical before and after, and nine stills of the two compositions were identical too. Stills from an install in `video/` alone matched them.

**Limits.** No check reads the types of the `.tsx` files or of the modules that no unit test imports. The installs have no lockfile. No render through `scripts/video-docker.sh` has completed since this change: in the run, its package install and Chrome Headless Shell download could not reach their hosts.
