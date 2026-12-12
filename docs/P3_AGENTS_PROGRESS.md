# P3 reference agents and drill progress

Plan: `docs/superpowers/plans/2026-10-25-p3-reference-agents-drill.md`. Spec: `docs/superpowers/specs/2026-10-23-autonomous-market-design.md`.

## Task 1 — agent kit in `@blink/client` (2026-10-27)

Scope: the code every later P3 task imports. No contract, migration, API or service code changed.

### What was built

- **`agentAbi`** (`packages/client/src/agent-abi.ts`): `parseAbi` lists for `registry`, `jurors`, `markets`, `resolution`, `faucet`, `usd`, `platformToken` and `anchor`. They hold the writes named in the spec's role steps and the views an agent reads before acting (`hasRole`, `creditOf`, `getMarket`, `getPosition`, `getDispute`, `slashableStake`, `balanceOf`, `allowance`), plus the events a role waits for. `examples/agent/run.ts` no longer carries inline ABIs or a role number: it uses `agentAbi` and `ROLE`.
- **Constants** (`packages/client/src/protocol-constants.ts`): `ROLE`, `QUESTION_CLASS`, `MARKET_STATE`, `OUTCOME`, `CREATION_GROUND`, `voteCommitment` and `templateIdFor`.
- **`quoteTypedData(quote, deployment)`** (`packages/client/src/verify-quote.ts`): the maker-side builder of the EIP-712 Quote. `verifySignedQuote` now uses it, so both sides of a fill share one domain and one type list.
- **`GM_LT_V1`** (`packages/client/src/templates/`): the parser moved from `packages/domain/src/gm-parser.ts` (`git mv`) to `templates/gm-lt-v1.ts` and gained `gmLtV1Outcome`. `templates/index.ts` exports `GM_LT_V1 = { cls, parserHash, uri, templateId }`. The subpath `@blink/client/templates/gm-lt-v1` is exported from `package.json`.
- **Re-exports**: `parseMarketSpec` and the type `MarketSpecV02`, so an agent never imports `@blink/schemas`.

### Decisions and limitations

- **The parser hash is pinned.** `parserHash` is keccak256 of the exact bytes of `templates/gm-lt-v1.ts`, the outcome function included. `tests/client-agent-kit.test.ts` recomputes it and holds the literal. Any edit to that file, even a comment or whitespace, changes the hash; the failure message says that a changed parser is a new template (new file, new hash, new `templateId`), never an edit of `GM_LT_V1`.
- **The content URI is a path.** `uri = /v1/content/<parserHash>`. The content store names bytes by keccak256, so the parser file uploaded to any API resolves there. The template is registered on chain with this relative URI; an agent resolves it against the API it uses. Uploading the parser bytes is the job of the creator agent or the drill, not of this task.
- **`CREATION_GROUND` order is a P3 convention.** The contract only requires `ground < 3`; the order (wrong class, ambiguous, manipulable) is the one in spec section 5.3, and the docs must say it is not enforced on chain.
- **`gmLtV1Outcome` is strict.** The extraction must be exactly one key, `thresholdBps`, an integer from 1 to 9999; anything else, and any ambiguous source, gives `null`. A negative or over-100% margin still compares as parsed.
- **`agentAbi` is not exhaustive.** A later task adds the entries it needs (the test compares each entry with the artifact, so a wrong signature fails at once).
- **Artifacts.** The ABI test reads `contracts/artifacts/<name>.json` like `tests/protocol-abi.test.ts`; run `pnpm check:contracts` first on a fresh checkout.
- `docs/M3_RESOLUTION.md` still names `parseGrossMargin` as a domain function; it is a v0.1 document under a historical notice and was left as written.

### Verification

- RED: the two new test files failed with their modules missing.
- `node --import tsx --test tests/client-agent-kit.test.ts tests/gm-lt-v1.test.ts`: 29 passed, 0 failed.
- `tests/client.test.ts`, `tests/client-verify-quote.test.ts` and the two Anvil taker-agent suites (which run `examples/agent/run.ts`): 57 passed, 0 failed.
- `pnpm typecheck` and `pnpm check:boundaries` pass; `client` still depends on `schemas` only.
- `pnpm build` and `pnpm build:pages` were not run locally; CI runs them.

## Task 2 — `examples/agents` runtime, the trader tick and the import boundary (2026-10-27)

Scope: the shared runtime every reference agent uses, the existing taker example turned into the `trader` role, the platform started from one function, and the rule that keeps agents on public surfaces. Only the trader role exists so far; the other roles are Tasks 3 to 7.

### What was built

- **`@blink/examples`** (`examples/agents`, private, workspace member through `examples/*`; depends on `@blink/client` and `viem`). `src/lib/env.ts` (`loadAgentEnv`, `createContext`, `AgentContext`), `session.ts` (`onboard`), `loop.ts` (`runAgent`, `RoleTick`), `state.ts` (`loadState`, `saveState`), `model.ts` (`Model`, `fixtureModel`), `world.ts` (`World`, `parseWorld`, `loadWorld`), `log.ts` (`createLogger`), `src/main.ts` (the entry point and the role table `ROLE_TICKS`).
- **Trader.** `examples/agent/run.ts` moved to `src/roles/trader.ts` and became `trader: RoleTick` (and `createTrader(options)` for tests). `runAgent(config)` is gone; its name is the loop's now. The exactly-once logic is the same code: `sendFill` and the consumed-digest and chain-time checks that decide when a fill is lost and a replacement RFQ is allowed. One addition: the fill is written to `state.fills` before it is sent, so a tick that fails or a restart settles that record first instead of buying again.
- **Platform.** `scripts/alpha/platform.ts` exports `startAlphaPlatform({ backend })`. The `postgres` backend is T11's code moved from `scripts/local-alpha.ts` (fresh database, a login per role, API, indexer and worker as processes, the fixed worker port with its ponytail comment, `ALPHA_FORECAST_SCHEDULE`). The `pglite` backend runs the API (identity, content, suggestions, RFQ relay, transaction tracking, forecasts, market reads, metrics), the chain indexer, transaction tracking and the worker's jobs in process over PGlite with every migration. Both build the same key-free service environments and call `assertNoRoleKeys` on each. `startLocalAlpha` is now a wrapper that adds the P2 scenario helpers.
- **Boundary rule** in `scripts/check-boundaries.mjs`: files under `examples/agents/src` may import only `@blink/client`, `@blink/client/templates/gm-lt-v1`, `viem`, `viem/*`, `node:*` and their own files; they must not contain `contracts/out`, `packages/` or `apps/`; they must not call `parseAbi`. `tests/agents-runtime.test.ts` runs the checker against a temporary tree.
- **Client.** `BlinkApiError` has an optional `retryAfterSeconds` (the `Retry-After` header of the refusal), which the loop honours.

### Decisions and limitations

- **Scopes.** The wallet-proof flow takes no scope list: every key it issues has all four scopes. `onboard` therefore cannot narrow a key to its roles' scopes.
- **API key lifecycle.** The secret is never stored. Each `onboard` issues a new key and revokes the one whose id is in the state, because an account may hold only a few keys. A restart costs two wallet challenges; the API allows 10 per address and 30 per IP per hour, so a drill that restarts many agents on one machine can hit that limit.
- **`AgentContext`** has the brief's fields plus `apiUrl` (so `onboard` can replace the anonymous `client` with a keyed one), `state` is a handle (`data` and `save()`), and `log` has a `redact` method that `onboard` uses for the API secret.
- **Loopback by default.** `loadAgentEnv` keeps the P2 example's rule that the node must be on this machine (`RPC_NOT_LOOPBACK`) before it checks `WRONG_CHAIN`, and the P2 `MAINNET_REFUSED` is now `WRONG_CHAIN`. A later change (2026-12-05) adds an explicit opt-in: with `BLINK_RPC_ALLOW_REMOTE=1` a remote node is accepted, only over `https:` (`RPC_NOT_HTTPS` otherwise); the chain check is unchanged and the RPC URL is masked in logs.
- **Faucet.** `onboard` claims when the balance is below `minRoleStake + registrationFee`, as specified; the trader claims again before a trade if the balance cannot cover the worst fill.
- **PGlite platform.** It uses the Anvil suites' test helpers (`tests/helpers/database.ts`, `anvil.ts`). It does not run the health, operator-status or alert services, and the worker's alert jobs are not scheduled. The worker's job handlers are process-wide, so one pglite platform per process.
- **Removed.** `examples/agent/` (the README's content moved into `examples/agents/README.md`). Links in the root READMEs, `docs/DEVELOPMENT.md` and two web docs pages were updated; historical P2 and M5 documents still name `examples/agent`.

### Verification

See `.superpowers/sdd/2026-10-25-p3-reference-agents-drill/task-2-report.md` for the commands and counts. `pnpm build` and `pnpm build:pages` were not run locally; CI runs them.

## Task 4 — resolution-side reference agents: proposer, challenger, juror, keeper (2026-10-27)

Scope: the four roles that settle a market, as ticks of the Task 2 runtime. The market-side roles (creator, maker, forecaster, trader) are Task 3. Only the contracts' public surface, the public API and `@blink/client` are used; `pnpm check:boundaries` is unchanged.

### What was built

- **`proposer`** (`examples/agents/src/roles/proposer.ts`): for an OPEN market past `closeAt` and before `proposalDeadline`, asks its model for the outcome. With one it uploads the evidence bytes to `/v1/content`, approves exactly the bond (`bondFor` of `proposerBondBps` of the maximum payout) and calls `propose` with `evidenceURI = /v1/content/<hash>`. When a round of its own dispute settles against its proposal, and the model's `appeal` says so, it approves the doubled bond and calls `appeal` once per dispute.
- **`challenger`**: in a PENDING market's creation window it calls `challengeCreation` with the ground its model finds (`CREATION_GROUND`) and the uploaded evidence. For a PROPOSED market inside its challenge window it calls `challengeResult` when the model's outcome differs from the proposed one, or when the proposal's evidence bytes cannot be fetched from `/v1/content` (a 404, `CONTENT_UNAVAILABLE` or a hash mismatch): an unsupported proposal, the P2 Task 12 rule.
- **`juror`**: for each open dispute round in its commit phase it decides a vote, saves `"<choice>:<salt>"` to `state.salts` **before** the commit transaction is sent, and commits `voteCommitment(...)`. Creation dispute: 1 iff the model objects. Result dispute: the model's outcome; an unsupported proposal is voted against (the other outcome). It never votes where it is the creator, challenger or proposer or holds a position (it skips, creates no salt, logs `skipped_vote`), and skips when the contract says it is not eligible (`ConflictedJuror`, `InsufficientCredit`, `NoWeight`, `DeadlineViolation`). It reveals in the reveal phase, and once the dispute is final it settles the votes (losers first, anyone's, so one absent juror cannot block the rest). Its reward claims do not depend on disputes (see "Juror reward claims follow the stream").
- **`keeper`**: `open` after the creation window; `finalizeUnchallenged`; `finalizeTimeout` past `hardDeadline` (any non-final state); `settleRound` after the reveal phase; `finalizeDispute` after the appeal window; `distributeFees` of FINAL markets; `anchor` of every closed forecast-window root `BlinkAnchor` does not hold. A transaction that loses a race to another keeper (`InvalidState`, `AlreadySettled`, `AlreadyDistributed`, `AlreadyAnchored`) is logged once as `{event:"raced"}`; any other failure propagates.
- **Shared helpers** (`examples/agents/src/lib/resolution.ts`): chain time, paged market lists, evidence availability, bonds, and `attempt`, which matches a revert by its **custom error name**. A transaction that was mined and reverted is replayed with `simulateContract` to get the name.
- **`agentAbi`**: `registry.bondFor`, and the custom errors the roles tell apart (`markets`: `InvalidState`, `AlreadyDistributed`, `CreationWindowActive`, `CreationChallengePending`; `resolution`: `MissingRole`, `InvalidState`, `DeadlineViolation`, `AlreadySettled`, `LosersPending`, `NoMoreAppeals`, `ConflictedJuror`, `InsufficientCredit`, `NoWeight`, `InvalidVote`; `anchor`: `AlreadyAnchored`). The artifact-match test now also compares `error` entries.
- **`main.ts`**: the four roles are added to `ROLE_TICKS`.
- **Platform**: `startAlphaPlatform({ backend: "pglite", publicReadLimit })` takes an optional public read bucket (default unchanged: 60 calls, then 1 a second per client IP).

### Decisions and limitations

- **Restart safety.** A salt with no recorded landing is reconciled against the `VoteCommitted` event at the start of every tick, whatever the commit window; if the commit did not land and the window is open, the same saved commitment is sent again (the contract takes one vote per juror and round, so this cannot commit twice). Reveals are done before anything that calls the API.
- **Rate limit.** All agents of a drill share one client IP, and the pglite platform's public read bucket (60 calls, 1 a second) is far below what eight agents polling every 2 seconds spend. The commit, reveal and appeal windows are 30 seconds, so a drill on the default bucket will see 429s inside those windows. The Task 4 tests pass a large bucket; Task 6 needs a decision (a larger bucket for the drill, or fewer reads per tick).
- **Slashing is not repaired.** A proposer or creator that loses a dispute has its role stake slashed below the minimum and loses the role (`MissingRole` on its next transaction). The roles do not top themselves up; the tests restore the role with `addRoleStake`.
- **Damaged content.** `/v1/content` answers damaged bytes with `503 CONTENT_UNAVAILABLE`; the code is now in the schemas' `ErrorCode` (the only change to `packages/schemas`). `evidenceAvailable` treats a 404, `CONTENT_UNAVAILABLE` and a hash mismatch as unsupported evidence; every other error, a parse error included, propagates.
- **Keeper reads.** One `listMarkets` per live state per tick; a FINAL market is paged until all its windows are CLOSED with a root, so a market with a rootless window is rescanned every tick (marked `ponytail`). Ten pages of 100 per state is the ceiling.
- **Retries (fix round 1).** The juror saves its salt before every commit send, retries included; reward claims that fail for a transient reason are retried on the next tick (see "Juror reward claims follow the stream"); the challenger keeps separate creation and result lists per market.
- **Time.** The tests move Anvil's clock to the next deadline (`evm_setNextBlockTimestamp` and a mined block) instead of waiting 330 s of real time. The platform's own clocks only gate the index's freshness, which the tests wait for.

### Verification

See `.superpowers/sdd/2026-10-25-p3-reference-agents-drill/task-4-report.md` for the commands and counts. `pnpm build` and `pnpm build:pages` were not run locally; CI runs them.

## Task 3 — market-side reference agents: creator, maker, trader, forecaster (2026-10-27)

Scope: the four market-side roles of `examples/agents`, each a `RoleTick`, wired into the role table of `main.ts`. The resolution-side roles are Task 4.

### What was built

- **Creator** (`src/roles/creator.ts`). For each draft of `model.questions()` not yet created: clamp `maxPairs` to what `createMarket` accepts now (market cap, the juror security bound `attackCost * 10000 / securityMultipleBps - openPayoutTotal`, and the creator's exposure limit), register the template if neither its state nor `GET /v1/templates` has it (`GM_LT_V1` after uploading the parser bytes read through `import.meta.resolve("@blink/client/templates/gm-lt-v1")`; class B and C use `registerTemplate(cls, 0x0, "blink:generic-v1")`), upload the exact spec bytes, approve the creation bond, call `createMarket` with `specURI = /v1/content/<specHash>`. With no room it logs `cap_exhausted` (again only when the room changes), sends nothing and tries again on a later tick. The chosen draft or suggestion is saved first (`state.intents`: exact spec bytes and `specHash`); a later tick or a restart reuses those bytes without asking the model, looks for its own `MarketCreated` with that hash, and marks the item done only after the market exists, so a creation that landed but was not recorded is not paid for twice, whatever the model now answers.
- **Suggestions.** The creator claims only suggestions whose status is `OPEN` and for which `model.fromSuggestion(text)` has a draft. The claimed id is saved before the spec is built (`spec.suggestionId` is set); a claim from an earlier run is resumed. A `409 ALREADY_CLAIMED` is logged once as `suggestion_already_claimed` and nothing is created for it.
- **Maker** (`src/roles/maker.ts`). Deposits 100 bUSD once (sent with an explicit nonce read after the approval is mined and saved first; an unresolved attempt is re-sent with the same nonce, so it lands at most once, and every tick asks the chain for a `MakerDeposited` of its own first), then quotes each open RFQ in a market where `model.probabilityBps` is non-null: the model's probability for the RFQ's side plus 300 bps (clamped to 1..9999), signed with `quoteTypedData`, living 30 s (or until close). `makerStop` sends `incrementMakerEpoch`; `main` calls it after the loop ends on SIGTERM/SIGINT (`ROLE_STOPS`).
- **Forecaster** (`src/roles/forecaster.ts`). Signs the `Forecast` struct for every OPEN window of an OPEN market where the model has a view and submits it, once per window (window ids in the state).
- **Trader** (`src/roles/trader.ts`). Takes only markets whose spec can be read and where the model has a view; the side is the one the model favours (YES from 50%). After the first verified quote it waits a grace period (twice the poll interval by default) so that a second maker can undercut it, then takes the cheapest still good quote. If the model's probability for that side beats the price by less than 500 bps it logs `no_edge` and records the market as passed. The rest (pending-fill journal, exactly-once fill, redemption, backoff) is unchanged.
- **Shared schema.** `ApiErrorCode` gained `ALREADY_CLAIMED`: the suggestion claim route answers `409 ALREADY_CLAIMED` but the code was not in the enum, so the client threw a `ZodError` instead of `BlinkApiError` (the same gap M5 fixed for the faucet codes). One line in `packages/schemas/src/core.ts`; no route changed.
- **agentAbi** gained `registry.limitMultiplierBps`, `registry.bondFor`, `jurors.attackCostMicros`, `markets.openPayoutTotal`, `markets.openPayoutByCreator` and the `MakerDeposited` event.

### Decisions and limitations

- **Claims are not exclusive (P2).** Each creator claims a suggestion once; two different creators can both claim it and both create a market, each posting its own bond, because `DuplicateSpec` is per creator. The creator therefore reads the queue for `OPEN` suggestions only. What is tested is a duplicated process with one key. Distinct creators that read `OPEN` at the same instant can both create: a known limit.
- **The edge is measured against quotes.** There are no quotes before an RFQ, so the trader posts an RFQ where it has a view and gates the fill on the 500 bps edge. A market passed on is not looked at again.
- **Unreadable specs.** A market whose spec cannot be read, or that the model has no view on, is never traded: no RFQ and no fill. There is one code path and no compatibility flag. The P2 trader scenarios keep their assertions; their harness changed instead: `rfq-stack` stores a readable spec for the market it creates, and the harness model gives a 7000 bps view of every market (the makers there quote 4000).
- **Class B and C template.** One generic template per class (`registerTemplate(cls, 0x0, "blink:generic-v1")`), registered by whichever creator needs it first; its first use gets the longer creation window. The URI is a constant in `creator.ts`.
- **Schedule.** `closeInSeconds` counts from the end of the creation window including the extra first-use window, which is always added (a reviewed template just gives a market that is open slightly longer). The proposal deadline is close plus 120 s; the hard deadline adds the result challenge window, `maxRounds` rounds and 60 s of slack.
- **Log noise.** `cap_exhausted` is logged once per draft or suggestion while the room is unchanged (per process; a restart says it once more).

## Task 5 — agent documentation and `/llms.txt` (2026-10-28)

Scope: the docs site only (`apps/web/content/docs`, `apps/web/lib/docs`) and the tests that keep it true. This is the documentation slice of P3; the autonomous drill (Task 6) is not done. At the time of this task, nothing was deployed. Generation `p2-alpha-1` is now on Base Sepolia ([deployment page](../apps/web/content/docs/deployment.md)).

### What was built

- **Role pages.** `creator`, `maker`, `trader`, `forecaster`, `proposer`, `challenger`, `juror` and `keeper`, each with exactly the H2s Duties, Stake or bond, Income, Credit, Risks and Steps. Steps name each route and each contract call as in the OpenAPI document and `agentAbi`, and send the reader to `GET /v1/deployment` (`params`) for every figure.
- **Start-here and reference pages.** `agents` (rewritten, five H2s kept), `onboarding` (renamed from `joining`), `trust`, `roles`, `lifecycle`, `concepts`, `faq`, `architecture`, `index`, `client`, `errors`, `contracts` (new, generated from `agentAbi`), plus the Access note of `api` (the table stays generated). `deployment` records generation `p2-alpha-1`. `question-proposer` and `resolution-reporter` are deleted.
- **`/llms.txt`.** `llms.ts` renders H1 `Blink`, a blockquote, `## Start here` (agents, onboarding, trust), `## Roles` (the eight role pages), `## Reference` (contracts, api, errors, client) and an `Optional` section for the remaining pages, each as an absolute link to the page's `.md`.
- **Tests.** `tests/agent-docs-coverage.test.ts` (new) and `tests/web-docs-content.test.ts` / `tests/web-docs-lib.test.ts` (updated).

### Decisions and limitations

- **Tests that make the pages track the code.** Each role page's Steps must name every ABI function/event and every client method its reference source uses; every cited route must be in the OpenAPI document and every cited call in `agentAbi`; the signature block of `contracts.md` must equal the regenerated `agentAbi` signatures byte for byte; `client.md` must name every method of `createBlinkClient`; the Params fields each role page names must exist in `ProtocolParams`.
- **Claim scan over every page.** No page may carry a v0.1 term as current, a transition notice or a link to a removed page. `deployment` records generation `p2-alpha-1`.
- **Idempotency.** Of the agent-facing writes only `POST /v1/markets/{id}/forecasts` takes an `Idempotency-Key`; the pages say so (the earlier text claimed every POST did).
- **Limits are stated.** The relay polls (no push delivery); the token price is a fixed test price; `CREATION_GROUND` numbering is a P3 decision that is not enforced on chain; no ERC-8004. Generation `p2-alpha-1` is on Base Sepolia. The stale `lifecycle` sketch and `architecture-sketch.jpg` were deleted (fix round 1), with their references in `sketches.ts`, `check-pages-export.mjs` and the sketch tests.

### Verification

- `node --import tsx --test tests/agent-docs-coverage.test.ts tests/web-docs-content.test.ts`: 21/21 pass.
- `pnpm typecheck`: exit 0. `pnpm check`: 610/610 pass, on `2cda065`.
- Branch CI run 40647144776 on `2cda065`: check (with `pnpm build`), browsers (with `pnpm build:pages`) and contracts all pass. The browser `docs copy actions` test now uses `/docs/client`, because the rewritten `forecaster` page has no code block.
- Not run locally: `pnpm build`, `pnpm build:pages` and Playwright. CI is the evidence.
- The postgres, drill, alpha, Anvil and Foundry suites were not rerun for this task, because it changes no code they load. The compiled-contract tests in `pnpm check` need `contracts/artifacts` (gitignored).

## Task 6 — one-command autonomous reference-agent drill (2026-10-28)

### Built

- Added `pnpm alpha:autonomous` with separate agent processes, distinct funded Anvil accounts, per-scenario deadlines, JSON reports, and per-agent logs. The 14-agent world covers two creators, two makers, two traders, a forecaster, honest and lying proposers, a challenger, three jurors, and a keeper. The creation-challenged creator and lying proposer have no later duties.
- The drill runs normal class A, result dispute, creation challenge, no-proposal timeout, and suggestion scenarios. It cross-checks public API results against chain events and balances, role credit, and an incremental-index rebuild.
- Class A fixture judgements require the agent's own belief entry; a regression test and drill assertions verify the lying proposer acts only on its dispute market.
- Added a public API read-bucket setting for the shared loopback IP. Production remains at capacity 60 with refill 1 per second; the drill uses capacity 600 and refill 100 per second. Anvil account-count support supplies distinct funded accounts without platform wallet funding.
- CI runs both the PostgreSQL success drill and the named stalled-timeout regression, and retains `tmp/alpha-autonomous/` on failure. Its 31-minute limit is `ceil(904s/60)+15m`, based on the measured timeout scenario.

### Schedule and R6

The deployment parameters give `creationWindow + firstUseExtraWindow = 90s`, a 120-second proposal window, a 60-second result challenge window, three 90-second dispute rounds, and 60 seconds of hard-deadline margin. The world uses `closeInSeconds = 300` for normal, suggestion, and timeout, and 200 for the challenged result market.

- Normal and suggestion close at +390s and can first finalize at +452s. Dispute round 2 opens at +442s, so neither is finalized before it opens.
- The timeout market reaches its hard deadline at +900s (`390 + 120 + 60 + 3×90 + 60`). It has no proposer. Even the conservative upper bound of normal plus suggestion is two finalized markets, below the phase-in threshold of three; the computed finalized count at round-2 opening is zero. Creation is CANCELLED and does not increment `finalizedCount`.
- The drill checks `creditThreshold == 0` on every creation and result dispute round. It does not alter protocol parameters or chain time.

### Verification status

- `pnpm check:contracts`, `pnpm build:services`, the four service build smoke tests, `pnpm exec tsc --noEmit`, and `git diff --check` passed.
- The original Task 6 PGlite run passed all scenarios and global checks in 954s: normal 454s, dispute 447s, creation 92s, timeout 904s, suggestion 454s. Its expected minimum was 14 wallet challenges (one per onboarding), not a measured attempt count; retries can spend more. A previous run exposed that the public account API uses uppercase role names (`TAKER` for the agent's `trader`); the drill now maps and cross-checks those names. The original PostgreSQL and `pnpm check` results are recorded in the Task 6 external report; fix-round verification is below.

### Fix round 1

- Shared reference-agent `send` estimates gas for its account and adds 25% headroom. This fixes the reproduced faucet race: a same-second estimate updates an existing token supply checkpoint, while a claim mined in a later second appends one. Sequential juror-first onboarding remains to put stake before creation-dispute snapshots.
- Normal checks chain logs through finalization for the absence of creation and result challenges. Timeout compares the finalization block timestamp with the actual chain market's hard deadline. Creation requires a nonempty API round list matching the settled chain round count before checking zero credit thresholds.
- The test launcher owns signal and exit cleanup for each detached process group, forwards SIGINT/SIGTERM, retains bounded SIGKILL fallback, checks cleanup on normal exits, and unregisters handlers after the group is gone. Cheap regressions cover both signals and launcher exit.
- Reports now call the inferred roster count `expectedMinimumWalletChallenges`: one per planned onboarding, not measured wallet-proof attempts. Successful default runs expect at least 14; the keeper-removed fixture expects at least 13. Retries and restarts can use more.
- The onboarding guide explains the verified checkpoint estimate/mining boundary and the reference agents' gas headroom. Existing esbuild size warnings remain the accepted baseline; no warning suppression or bundle change was added.

- Final merged-tree verification passed: `pnpm check` (614 tests, no failures/skips, plus root/web types, contracts and dependency boundaries), `pnpm test:anvil` (72 tests, no failures/skips), and the PostgreSQL autonomous suite (2 tests, no failures/skips, 1,067.238s). The PostgreSQL success drill took 945s; its scenario durations were normal 450s, dispute 446s, creation 93s, timeout 900s and suggestion 455s. Its keeper-removed fixture named timeout at 60s with indexed state PENDING. Port 3002 was free before and after the suite.
- The final PGlite CLI passed all five scenarios and global checks in 976s: normal 452s, dispute 447s, creation 94s, timeout 898s and suggestion 458s. Scenario polling starts after market creation; the finalization block was independently checked against the actual hard deadline. The 31-minute CI bound remains conservative.
- Focused checks passed: docs 21, runtime 11, existing send receipt/account/headroom tests 3, cancellation 3, and the new gas regression 1. The gas regression first reproduced `FAUCET_CLAIM_REVERTED` with the old send; the fix submits 153,784 gas for a 123,027 estimate and succeeds using 145,631. An initial full check found three missing estimator stubs, which were corrected before the final passing check.
- Limits: CI, `pnpm build` and `pnpm build:pages` remain controller-owned and were not run here. This completes Task 6 fix round 1, not the whole P3 milestone. No push was attempted, per the dispatch.

## Task 7 — optional LLM agent demo (2026-10-28)

The optional demo starts from `/llms.txt`, discovers docs and chooses roles through guarded tools. It uses operator model credentials, keeps its wallet and issued API key in memory, and writes a redacted transcript. It is not run in CI. The wallet challenge requires an additional personal-message signing tool.

Fixture tools: 5/5 passed; `pnpm check:boundaries` and `pnpm typecheck` passed. Later full runs of `pnpm test` and `pnpm check` passed with 621/621 tests each; the final fix-round `pnpm check` passed 622/622. The SDK call-shape audit and details are in the Task 7 report. The live paid demo was not run; the transcript has therefore not yet demonstrated autonomous onboarding. This completes Task 7 only, not the P3 milestone.

Pre-review fixes (2026-10-28): `api_request` takes an optional `idempotencyKey` (POST only, validated with the API's `IdempotencyHeaders` rule) so the demo can forecast; a relative `fetch_doc` path resolves under the web URL's base path, so `llms.txt` is found on GitHub Pages. `pnpm alpha:serve` (`scripts/alpha-serve.ts`) keeps the pglite platform up for the demo and prints the API and RPC URLs and a funded public test account's address; the README documents it and both ways to point `BLINK_WEB_URL` at the docs (the Pages site, not fetched from here, and a local `next dev --webpack` server, verified). Verification: `pnpm test` 617/617, `pnpm check` and the `alpha:serve` test (`tests/anvil/llm-agent-serve.test.ts`) pass; see the Task 7 report. The live paid demo is still not run.

Fix round 1 (2026-10-28): API paths reject percent-encoding and response API keys are masked recursively; typed signing rejects caller-defined domain types, and personal signing consumes a successful wallet challenge once. SDK input validation now runs inside the redacted transcript wrapper. Fixture regressions cover these guards and the SDK runner; the local serve test clears its shutdown timer. Full verification and its counts are recorded in the Task 7 report. The paid live demo remains untested.

## Task 7b — CDP server wallet check (2026-10-29)

`pnpm check:cdp-wallet` runs `tests/cdp/cdp-wallet.test.ts`, a manual check that a Coinbase CDP server wallet (`@coinbase/cdp-sdk` 1.60.0, account `blink-p3-check`) can onboard and sign every agent payload against the local Anvil platform. It is not part of `pnpm test` or CI, and CDP only signs: no CDP faucet or send, nothing goes to Base Sepolia. The three `CDP_*` credentials are read from the env file named by `BLINK_CDP_ENV` (default `~/.config/blink/cdp.env`); the test skips with a printed reason when any is missing, and never prints them. The script runs the test through `tests/cdp/run.mjs`, which masks every output line for the three known values (`tests/cdp/mask.mjs`, covered by `tests/cdp-redact.test.ts`). Failures of the run are reported by stage name, error class and HTTP status only (`tests/cdp/redact.ts`).

The CDP account is the maker and forecaster of the reference runtime: faucet claim, `register`, `joinRole(MAKER)` and `joinRole(FORECASTER)`, an API key from the wallet challenge and verification, a signed quote that the reference trader verifies with `verifySignedQuote` and fills on chain, and a signed forecast that the forecast route accepts. All the checks live in one function over a viem `LocalAccount`; `AgentContext.account` and `walletClient` are widened from `PrivateKeyAccount` to `LocalAccount` for this.

Verification: the same function passed once with a custody-shaped local account (an Anvil public test mnemonic account wrapped with viem `toAccount`, funded with `anvil_setBalance` as test setup); the temporary harness was deleted before commit. `zod` 4.6.5 (the version the workspace already uses) is also pinned at the root: without it the SDK's `zod` 3 made pnpm give the root a second `viem` copy, which broke an `instanceof` check in `tests/tx-tracking.test.ts`. `pnpm check` passes (627 tests) and the skip path was run with a nonexistent env file. The operator ran it once with real CDP credentials on 2026-10-29 (`@coinbase/cdp-sdk` 1.60.0): 1 test, 1 pass, 0 skipped, in 185 s. An earlier attempt failed at stage `acquire` with `UnknownError` because the stored wallet secret was truncated; the operator generated a new one, and the stage report was enough to find the cause without printing any key material.

## Final state

Tasks 1–7 and 7b are merged; CI is green. The whole-branch P3 review remains open, and P4 is next. On the merged tree `pnpm check` passed 640/640 tests, `pnpm test:postgres` 37/37, `pnpm test:anvil` 73/73, and `forge test --root contracts` 240/240 in 17 suites. The PostgreSQL CI autonomous success test took 934 s; the operator’s manual CDP server-wallet check passed 1/1 in 185 s. See [delivery](P3_REFERENCE_AGENTS.md) for the remaining limitations and verification.

## Final review fixes — 2026-10-30

This fix round adds wallet-challenge validation against the API origin and requested operation, proposer appeal reconciliation, maker redemption of positions from fills, and independently enforced scenario deadlines. Agent guides now distinguish protocol Unix seconds from ISO-8601 timestamps and list all eight roles. The uncertain-fill timeout and CDP masking limitations remain as recorded above. On `969eb38`, `pnpm typecheck` and `pnpm check:boundaries` passed, `pnpm check` passed 641/641, `pnpm test:postgres` 37/37, `pnpm test:anvil` 73/73, `forge test --root contracts` 240/240, and the PostgreSQL autonomous test 3/3 in 1080 s.

The scoped re-review found all six findings addressed and one wording regression, since fixed. The fixes merged to main as `3e61fcb` with CI green, which closes the P3 review.

## Flaky maker-deposit test — 2026-11-22

The `tests/anvil/agents-market-roles.test.ts` test "a maker whose deposit is still unmined sends it again with the same nonce, and exactly one deposit lands" failed once in CI (run 45004554067 on `03e1b65`, first attempt) and passed on the rerun. The fix merged as `39c97c3`.

- **Cause.** The alpha platform's heartbeat calls `anvil_mine` every second. `anvil_mine` also mines the pending pool while automine is off, so the test's "not mined" assertion passed only when it ran before the next tick.
- **Fix.**
  - `scripts/alpha/platform.ts` starts the heartbeat through `startHeartbeat`, which returns `stop`, `pause` and `resume`.
  - A tick is skipped while the heartbeat is paused or a block is still being mined. `pause()` waits for that block, so no heartbeat block lands until `resume()`.
  - The test pauses the heartbeat before it turns automine off, and resumes it in a nested `finally` once automine is back on. It waits 1.5 heartbeat intervals before the assertion, so the race would show every time if it came back. The assertion is unchanged.
  - A test that turns automine off to hold a transaction pending must pause the heartbeat first.
- **Verification.**
  - Before the fix, a block forced into that window, and the real heartbeat with the pause removed, both failed the assertion.
  - After the fix: `pnpm check` 669/669, `pnpm test:anvil` 73/73, and the test file 10/10 three times.
  - `pnpm alpha:local` was not run locally. CI run 45019282161 on `39c97c3` passed every job: check, contracts, postgres, browsers and alpha-local.
  - The nightly autonomous drill uses the same platform. Its first run after the fix, run 45083560141 on `951de97` (2026-11-22), passed.

## Juror reward claims follow the stream — 2026-12-09

Issue #38. The reference juror claimed `BlinkJurors.claimRewards` once per settled dispute and then never again for it. The rewards are a pooled seven-day stream (`notifyReward`, Synthetix style), unrelated to the dispute voted in, so a claim made when little had accrued (at the extreme, nothing: a zero claim succeeds silently) collected the first seconds of the stream and the rest waited for some later claim.

- **Change (agent only, no contract change).** Each tick, after settling, the juror works out the claimable bUSD from the public views (`rewards`, `userRewardPerTokenPaid`, `rewardPerTokenStored`, `rewardRate`, `lastUpdateTime`, `periodFinish`, `totalStaked`, `stakeAt`; added to `agentAbi.jurors`), mirroring `_accrue` and `_settle`, and claims when it reaches `BLINK_JUROR_MIN_CLAIM_BUSD` (default 1 bUSD) or, once the stream has ended, when anything is left.
- **A claim counts only with its event.** `claimed_rewards` is logged with the amount when the receipt carries this juror's `RewardsClaimed`; a successful receipt without it is logged as `claim_empty`.
- **A refusal blocks the claim, not the votes.** A claim the chain refuses is logged once as `claim_blocked` with the revert name and recorded under `acted["juror.rewardsBlocked"]`; no claim is sent until the operator stops the agent, deletes that entry and starts it again. A claim counts as refused when the node rejects it with a revert, or when it was mined and reverted and its replay (`simulateContract`) reverts too (`REVERTED` when the replay names no error). A mined revert that replays fine (out of gas, say; `claimRewards` has no custom error) is logged as `claim_failed` and blocks nothing, so one such failure cannot stop every later claim. A transient failure is retried on the next tick.
- **Old state.** The lists `juror.claimed` and `juror.claimBlocked` (dispute ids) of an earlier version are ignored; they stay in the file and do no harm. A claim an old version had blocked is tried once more under the new rules.
- **One block.** The eight views of the estimate are read at one block, whose timestamp is the estimate's `now`, also for the stream-ended test, so that a block mined between two reads cannot skew it.
- **Tests.** `tests/anvil/agents-resolution-roles.test.ts` gained scenarios: the juror claims again after the stream has accrued for three days (the reproduction of #38, which starts its own stream and passes when run alone), a restart over a state file with the old `juror.claimed` and `juror.claimBlocked` lists, and after the stream has ended the leftover below the minimum is claimed once and nothing is sent when nothing is owed; the estimate is checked against the paid amount. The tests of the full arbitration, the failed and refused claims and the restart changed from "one `claimed_rewards` per dispute" to "a claim of what accrued, with the bUSD balance rising by the logged amount".
- **Verification.** `pnpm check` 1824/1824, `pnpm test:contracts` (240 tests), `pnpm test:contracts:seeds`, `pnpm test:anvil` 78/78, and the resolution-roles file 17/17 five times in a row; `pnpm build` and `pnpm build:pages` with `node scripts/check-pages-export.mjs`. `pnpm test:browsers` not run locally; CI runs it. Before the change, the new "claims what its reward stream has accrued" scenario failed (the juror sent no claim after the stream had accrued for three days), run alone against the earlier `juror.ts`, and the reworked scenarios failed on the missing `amount` of `claimed_rewards`. In the fix round, the scenarios for a mined revert that replays fine and for one whose replay reverts failed on the earlier code (the juror blocked on the first).
- **Known limit.** The amount is an estimate used only as a trigger. If it ever exceeds what the chain pays, the claim is logged as `claim_empty` and sent again on a later tick, once per tick at most.

## Bounded, incremental event reads in the reference agents — 2026-12-12

Issue #57. Six reads in the reference roles asked the chain for events from the deployment's `startBlock` to the head: the creator's `MarketCreated`, the maker's `MakerDeposited` and (every tick) `QuoteFilled`, the proposer's `Appealed`, and the juror's own `VoteCommitted` / `VoteRevealed` and all `VoteCommitted` of a dispute. On `p2-alpha-1` that is about three million blocks and grows by about 43,200 a day; the public Base Sepolia endpoint refuses an `eth_getLogs` over 200 blocks (error code -32614), and free provider tiers allow as few as 10. Every one of these reads failed there, on every tick.

- **One helper.** `src/lib/events.ts` (`scanEvents`) reads an event query forward in chunks of at most `BLINK_LOG_BLOCK_RANGE` blocks (optional, 1 to 100000, default 200) from a cursor kept in `state.chain.scans` with the facts found so far, and saves it. A tick reads at most `BLINK_LOG_CHUNKS_PER_TICK` chunks (optional, 1 to 1000, default 20) over all the queries of a role, so a long downtime is caught up over several ticks. The creator, maker, proposer and juror ticks are wrapped in `withScanBudget`.
- **Where a cursor starts.** `chain.origin` is the head when the state is first created, written by `createContext` before anything is sent. A dispute's votes start at the block of the start of the earliest round the juror voted in (`blockAtOrAfter`, a search over block timestamps, once per dispute; the round's start time is saved with the commit under `acted["juror.round-start"]`). A state file from before this change has no origin and starts at the deployment's start block.
- **A deleted state directory.** A new state refuses a wallet that has already sent a transaction (`STATE_NEW_WALLET_USED`) unless `BLINK_LOG_FROM_BLOCK` names the block to read from (the deployment's start block is always safe). Chosen over a warning because the failure it prevents is a second market, deposit or appeal; the cost is one explicit variable for an operator who reuses a key.
- **Waiting.** A found fact is final at once. The absence of one counts only once the cursor has reached the head: until then the creator creates nothing, the maker sends no deposit and quotes nothing, the proposer sends no appeal, and the juror settles no finished dispute. The juror's commit and reveal do not wait, because the contract takes one vote per juror and round. The proposer reads the nonce before the events, as before.
- **Range refusals.** A node's refusal of the range (code -32614, or wording such as "limited to 200 range", "block range", "more than 10000 results"; code -32005 only with such wording, because nodes also use it for rate limits and quotas, which pass through unchanged) is raised as `LOG_RANGE_REFUSED` and logged as `log_range_refused` with the range in use; the cursor does not move, and the operator lowers `BLINK_LOG_BLOCK_RANGE`. The range is not halved automatically: a hidden retry would hit a rate-limited provider again, and an explicit value is predictable.
- **Best-effort scans.** The catch-up scans at the top of a tick (the juror's own commits and reveals, the proposer's appeals before it proposes) are best effort: a failed read is logged as `scan_failed` with the scan key and a code, counts as incomplete, and the tick goes on, so a failing node does not cost a reveal or a proposal. The juror recovers a commit whose answer was lost from the facts found so far, so a failed scan recovers nothing. The scans that gate the creator's creation, the maker's deposit and the proposer's appeal still stop the tick when they fail.
- **Memory.** The maker reads every `QuoteFilled` (its `maker` argument is not indexed) and keeps only the markets of its own fills; a dispute's vote list is dropped once the juror's votes in it are settled. A failed save of a cursor is logged as `scan_save_failed` and does not stop the role.
- **Tests.** `tests/agents-event-scan.test.ts` (the helper, the state's origin, `blockAtOrAfter`, state validation, a node limited to 10 blocks), `tests/agents-event-reads.test.ts` (the four roles against a fake node that refuses more than 200 blocks on a chain 3.2 million blocks past the deployment start: a first run reads nothing below the creation block, facts found in several chunks are all found, a restart reads only new blocks, no creation, deposit or appeal while a cursor lags, at most the configured chunks per tick) and the environment test in `tests/agents-runtime.test.ts`. Before the change all 13 role tests failed with the node's range refusal and the helper's test file failed to load; the environment test failed because the variables were dropped. Two anvil scenarios and two keeper scenarios that start a second state directory for a wallet that has sent transactions now name `logFromBlock`.
- **Verification.** `pnpm typecheck` and `pnpm check` 2016/2016 (2020/2020 after the review fixes), `pnpm test:contracts` (240 tests), `pnpm test:contracts:seeds`, `tests/anvil/agents-market-roles.test.ts` 10/10, `pnpm test:anvil` 77/78 in one run (the trader edge-gate test timed out waiting for a receipt while the files ran in parallel, and passed 1/1 on its own), `node --import tsx --test tests/alpha/autonomous.test.ts` 3/3 and `pnpm alpha:local` 1/1. The public Base Sepolia endpoint was not read by the tests. `pnpm test:browsers` and the page export were not run: no web code changed.
- **Known limits.** A cursor is the latest block, with no confirmation depth: a fact in a block that a reorg later removes stays in the file. A scan that lags is caught up at `BLINK_LOG_CHUNKS_PER_TICK` chunks per tick: with a range of 10 a day is 4,320 chunks.
- **Review.** Review 1 asked for two fixes (both Medium): the keep-alive scans at the top of a juror and a proposer tick must not abort the tick, and code -32005 must not by itself count as a range refusal (a rate limit or a quota uses it too). Both are fixed, each with tests that failed before the fix: a juror whose scan of its own commits fails still reveals a vote it knows is committed, and one whose next chain read fails still reveals; a proposer whose appeal scan fails still proposes; -32005 with "rate limit exceeded" and with "daily request count exceeded" passes through, while -32005 with "query returned more than 10000 results" and -32614 stay `LOG_RANGE_REFUSED`. Lows, recorded and not fixed:
  - the `STATE_NEW_WALLET_USED` check runs for every role, also for keeper, trader and forecaster processes that do not scan;
  - a commit whose answer was lost is recovered only once the own-commit scan reaches it; until then its reveal waits, and a re-sent commit's `InvalidVote` aborts that tick's remaining commits;
  - no test covers the juror committing or revealing while a scan lags;
  - the scan trusts the node's head: behind a load balancer, a head from a node ahead of the one serving `eth_getLogs` can move the cursor past logs that node has not yet seen, and a role may then repeat an action; this is not new (the old full reads had the same exposure);
  - one `eth_getBlockNumber` per scan call, which is fine at a 10 second tick;
  - a juror state from before this change scans its votes from the deployment's start block once per dispute.
  After the fixes, the three test files of this change passed 58/58 and the two role files under `tests/anvil` 27/27. Review 2 approved with Lows, recorded and not fixed: `scan_failed` is logged on every failing tick, while the README says once; the proposer test named for not appealing on a failed scan has no lost dispute, so only its proposing half is exercised there (the lagging-scan test covers the other); while a lost dispute is open, a gating appeal scan that throws every tick (for example a persistent `LOG_RANGE_REFUSED`) still skips that tick's proposals, as before this change.
