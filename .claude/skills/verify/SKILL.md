---
name: verify
description: Run a change in the real Blink app and collect evidence that it works, before a commit or a pull request. Use after changing the web app, the API, worker or indexer, the contracts, the reference agents, a script or the docs.
---

# Verify: run the change

Tests passing is not the evidence; the change working is. Start what you changed, drive it the
way its user would, and keep what you saw (output, an HTTP response, a screenshot). Then run the
cheap checks. People follow the same steps: this file is the one place that says how each part of
the system is started and looked at. The rules are in [docs/VERIFICATION.md](../../../docs/VERIFICATION.md).

1. Pick the sections below that match the paths you changed. `pnpm verify:plan` lists the
   commands; `pnpm review:checks` lists the reliability checks the change triggers.
2. Run the change and compare what you see with what the task asked for. A flow you changed but
   did not drive is reported as not verified.
3. Run `pnpm check:changed`.
4. Report each command with its real result. A command the host cannot run is "not run", with
   the reason; its CI job covers it.

If a check still fails after three attempts to fix the cause, stop and ask a person. Never make a
check pass by weakening it (skip, sleep, retry, looser assertion).

## Web (`apps/web`, `packages/schemas`, the docs content)

```sh
pnpm --filter @blink/web dev          # http://127.0.0.1:3000, ready in about 10 seconds
pnpm exec playwright screenshot --viewport-size=1440,900 --wait-for-timeout=3000 --full-page \
  http://127.0.0.1:3000/<page> <file>.png
```

- Look at the screenshot, at 1440x900 and at 375x812. Sections fade in on load, so a shot taken
  without `--wait-for-timeout` shows a half-empty page.
- The market pages read an API from the browser, and a local run has none that allows its
  origin, so they show "The API could not be reached" (`pnpm alpha:serve` sends no CORS headers
  and creates no market). Verify them with the Playwright specs that stub the API
  (`tests/browser/live-market.spec.ts`, `market-detail.spec.ts`, fixtures in `live-fixtures.ts`).
  A passing run keeps no screenshot, so to look at the page add a temporary
  `await page.screenshot({ path: "<file>.png", fullPage: true });` to the test that opens it,
  run that test alone (about 20 seconds), and remove the line before the commit:
  `pnpm exec playwright test -c tests/browser/playwright.config.ts market-detail.spec.ts --project=chromium-desktop -g "<test title>"`
- For the site against the real API, indexer and worker: `pnpm test:browsers:live` (about a minute
  and a half; needs `TEST_POSTGRES_ADMIN_URL`; Chromium). It creates one market and follows the list
  to its page (`tests/alpha/web-live`).
- After the merge, when the site was deployed: `pnpm walk:site` goes through the deployed site against
  the real API (about a minute, read only) and leaves a video and screenshots in
  `test-results/site-walk`. It looks at whatever is served at that moment. The `walk` job of the Pages
  run (artifacts `site-walk-desktop` and `site-walk-phone`) also waits for the build it deployed, so
  that job is the evidence for a deploy.
- Then the suites: `pnpm test:browsers` (builds first; all three engines), and
  `pnpm build:pages && node scripts/check-pages-export.mjs` for the static export.
- A change to how a page is produced also changes its siblings: the raw markdown under
  `/docs/*.md`, `llms.txt`, copied text and the Pages export. Open each one.

## API, worker, indexer and their packages

```sh
pnpm check:contracts                  # after switching branches: the platform deploys the compiled artifacts
pnpm alpha:serve                      # prints BLINK_API_URL and BLINK_RPC_URL, then READY (about 10 seconds)
curl -s "$BLINK_API_URL/v1/config"
curl -s "$BLINK_API_URL/v1/markets"
```

- `alpha:serve` runs the real API, indexer and worker on PGlite and a local Anvil with the
  contracts deployed. Call the route you changed, with a good input and with a bad one (malformed
  body, unknown id, someone else's resource), and keep the responses.
- A single app with no database: `pnpm --filter @blink/api dev` (port 3001, scaffold mode; a
  feature that is not enabled answers 501).
- The whole flow across the three services: `pnpm alpha:local` (about two minutes;
  needs `TEST_POSTGRES_ADMIN_URL`).
- Anything concurrent (two writers, a lock, a queue) needs real PostgreSQL: `pnpm test:postgres`.
  A PGlite run has one session and proves nothing about concurrency.

## Contracts and the mechanism model

```sh
pnpm check:contracts                  # compile, ABI hashes, EIP-170 sizes
node scripts/foundry.mjs forge test --root contracts --match-contract <Name> -vvv
pnpm test:contracts && pnpm test:contracts:seeds
pnpm test:anvil                       # off-chain code against the contracts on a local Anvil
```

- For a rule with a deadline or a cap, run it at the boundary and one step on either side.
- A rule change also changes its off-chain copies; `pnpm review:checks` lists them.
- Mechanism model or Q13 harness: `pnpm q13:invariants -- --scenarios 10000 --seed 1`.
- Nothing here deploys or broadcasts to a public chain. That is the deployment owner's step.

## Reference agents (`examples/agents`, `examples/llm-agent`)

- One role against the local platform: start `pnpm alpha:serve`, then run the agent as its
  [README](../../../examples/agents/README.md) shows, and read its log for the action you changed.
- The full lifecycle: `node --import tsx --test tests/alpha/autonomous.test.ts` (about 18
  minutes; needs `TEST_POSTGRES_ADMIN_URL`). CI runs it nightly, not per pull request, so a
  change to an agent or to a payout, timeout or resolution rule is "pending" until a run after
  the merge passes; start one by hand from the Actions page when the change is risky.

## Scripts, CI and the checks themselves

- Run the script on a real input and on a bad one, and keep the output.
- For a check: show it failing on a deliberate violation, then passing without it.

## Docs only

`node --import tsx --test tests/repo-conventions.test.ts`, and open every link you added.

## Keep this file true

When a step here is wrong, slow or missing, fix this file in the pull request that found it and
say so. It is a how-to guide, not one of the checks, so it needs no pull request of its own.
