# Fleet testnet run on p2-alpha-1: Plan

**Goal.** Run the agent fleet (the fleet repository, separate and private; testnet mode) against the deployed Base Sepolia generation `p2-alpha-1` for one full market lifecycle: two class B markets, created, opened, traded, forecast twice, proposed, one of them disputed, both finalized and redeemed. The run puts real markets, quotes, fills and forecaster notes on the testnet. Gate G1 (the API gate of the live freshness plan) and the live pages (#52, #53) need that data. The run uses `main` at commit `ef72ddf` (the bounded event reads of PR #73 for issue #57, plus #59); the confirmation-depth change (PR #76) is not part of it, and statements below about `STATE_NEW_WALLET_USED` and scan waiting are as of `ef72ddf`. This document plans the run. It sends nothing on chain and changes no code.

**Result.** The run took place on 2026-12-13 and 12-14; see [FLEET_TESTNET_RUN_DELIVERY.md](../../FLEET_TESTNET_RUN_DELIVERY.md).

**Tracking.** Issue #33 (the read-limit request and the G1 window), plan `docs/superpowers/plans/2026-12-08-direction-1-live-freshness.md` (gate G1, section 6), issue #28 (protocol findings that this run meets: items 2, 7 and 8).

**Plain terms used below.**
- **Fleet.** One supervisor process that starts one reference agent process per agent. Each agent has its own wallet, its own roles and its own beliefs from a world file.
- **World file.** The scripted questions, and what each agent believes about them (a probability, an outcome, an appeal choice). A fixture model answers from it. It also lists, per question, the source URLs the forecaster watches (section 4.3).
- **Generation.** One deployed set of protocol contracts. `p2-alpha-1` is the current one.
- **Class B.** A question that a person can check from a named source. It has no parser: a proposer says YES or NO and anyone may challenge.
- **T0.** The wall-clock time at which the creator sends `createMarket`. Every other time in this plan is T0 plus an offset. Phase 2 starts at 17:30 UTC, but `createMarket` lands a few minutes later (section 3.6), so T0 is read from the actual `openAt` and `closeAt`.
- **openAt, closeAt, proposalDeadline, hardDeadline.** The market's own schedule: trading opens, trading ends, the last moment for a first proposal, and the last moment for any resolution step (after it the only exit is `finalizeTimeout`, which ends the market INVALID).
- **Forecast window.** A time slot, owned by the API, in which forecasters may submit a signed probability. DAILY windows end at each UTC midnight; one PRE_CLOSE window ends before the market closes.
- **Tick.** The pause between two rounds of an agent's work. Here 10 seconds.
- **Quorum.** The least committed juror weight a dispute round needs. A round below it restarts.
- **Event read.** An agent's question to the chain "did I already do this?", answered from contract logs in chunks of `BLINK_LOG_BLOCK_RANGE` blocks (section 6, prerequisite 2).

---

## 1. Scope and decisions

**In scope.** Eleven agents, two markets, five phases (dry run, fund, create, trade, settle), the read-back of the result, and what to record.

**Out of scope.** Any change to Blink or to the fleet code. Measuring throughput or capacity. A dispute with an appeal (section 5 shows why it cannot work with the fleet's jurors). Deploying anything (the API freshness routes are already deployed: they answered 200 on 2026-12-12).

**Decided by the user (2026-12-10 and 2026-12-12).**

| Decision | Value |
| --- | --- |
| Day and time | Day D is 2026-12-13 and T0 is 17:30 UTC. Settlement falls on 2026-12-14 (section 3.6). |
| Roster | 11 agents: the 8 of `scenarios/testnet.json` plus `proposer-1`, `challenger-1` and `juror-2`. |
| Host | One host that stays up for about 22 hours. Secrets live in a private env file outside every repository. It holds `BLINK_FLEET_MNEMONIC`, `BLINK_FLEET_FUNDER_KEY`, `BLINK_FLEET_RPC_URL` (added by the operator), `BLINK_SOURCE_FETCHER=https` and `BLINK_LOG_BLOCK_RANGE=200`. Nothing in this plan reads, prints or copies a value from it. |
| RPC | The primary is the public Base Sepolia endpoint (it refuses an `eth_getLogs` over more than 200 blocks). A keyed provider is the fallback; its free tier allows 10 blocks per `eth_getLogs`, so the fallback needs `BLINK_LOG_BLOCK_RANGE=10` (section 6, prerequisite 2). |
| Sources | Two real, changing https feeds: the commit feeds of `nodejs/node` (main) and `vercel/next.js` (canary). The reference agent reads the real URLs, with no local copy (section 4.3). |
| Markets | A: the proposer says YES and nobody challenges (the normal path). B: the challenger disputes (the dispute path). |
| Sizing | `maxPairs` 30 on both markets, so both traders can fill (each fills 10 pairs). |
| Read limit | The operator raises `API_PUBLIC_READ_LIMIT` to `600,20` from 2026-12-13 22:00 UTC to 2026-12-14 16:00 UTC (section 6, prerequisite 3). |
| Approval | The user approved sending the run's transactions (fund, create, trade, settle) on 2026-12-12. |

**Open decisions for the user.** None.

---

## 2. What step 0 proved

Step 0 was a run of 12 agents (`scenarios/soak.json`) on a local platform with the `alpha` clocks (windows of 30 to 90 seconds).

| Run | World | Result |
| --- | --- | --- |
| 1 | As written | All 6 markets ended INVALID through `finalize_timeout`. The proposer and challenger never acted because the world gives them no `outcome` beliefs. |
| 2 | Outcomes added: proposer-1 `YES` on q1 to q6 and `appeal: true` on q2; challenger-1 and juror-1 `NO` on q2 and `YES` elsewhere | 4 markets closed with `finalize_unchallenged` YES. The 2 disputed markets ran 2 rounds (one appeal) and closed with `finalize_dispute` NO. Redemptions matched. About 20 minutes in all. |

So the lifecycle works end to end when proposer, challenger and juror have outcomes. It did not test: real clocks, a remote RPC, real sources, the API read limit, or a juror who is not the only staker.

Problems found, and what this plan does about each:

| Problem | Handling here |
| --- | --- |
| The trader does not skip a full market after `fill_missed` (`FILL_REJECTED_BEFORE_SEND`, probably `CapExceeded`). It retries until `RFQ_LIMIT_REACHED`. | `maxPairs` 30 leaves room for both traders (2 x 10 = 20), so no market fills up. Watch for `fill_missed`. Follow-up issue (section 11). |
| A `maxPairs` below the trader's quantity of 10 blocks the second trader. | Same sizing. |
| The fleet report counts no `tick_error` (about 150 to 200 per trader) and prints "no problems detected". | After every phase, count `tick_error` and `backoff` from the logs (section 7, "after every phase"). Follow-up issue. |
| The forecaster checked no source: the questions had no `sources`, so its watch list was empty. | Both questions list their real feed URL as a source (section 4). |
| No 429 locally, but the local read limit was 4000,400. | The testnet limit is 60,1 unless the operator raises it (section 6). |

---

## 3. The clocks, with arithmetic

All numbers are from `GET /v1/deployment` (generation `p2-alpha-1`, the `baseSepolia` preset of `packages/schemas/src/protocol-params.ts`).

### 3.1 From creation to close

```
creator:   closeAt  = T0 + creationWindow[B] 14400 + firstUseExtraWindow 3600 + closeInSeconds
contract:  openAt   = T0 + creationWindow[B] 14400 + (template reviewed ? 0 : 3600)
```

A template counts as reviewed once any market of it has been opened. The class B template `blink:generic-v1` has been used by one market only (market 1). The chain holds no `MarketOpened` event for market 1 (checked over its whole life), and no other class B market exists, so the template is unreviewed. Therefore:

```
openAt = T0 + 18000            (5 hours after creation)
closeAt = openAt + closeInSeconds
```

If another creator opens a class B market first, `openAt` moves to T0 + 14400 and the market is open one hour longer. Nothing in this plan depends on it, because every later time is counted back from `closeAt`.

### 3.2 Forecast windows

The API plans windows for OPEN markets only, and never backfills (`createWindowScheduler`, `plannedWindows`):

- DAILY: one window per UTC midnight that lies after the planning time and before `closeAt`. It opens 30 minutes before its deadline.
- PRE_CLOSE: one window with deadline `closeAt - 3600`, open from `closeAt - 5400`. These are the defaults (`FORECAST_PRE_CLOSE_LEAD_SECONDS` 3600, `FORECAST_WINDOW_OPEN_SECONDS` 1800); the worker's real values are the operator's and are not readable from outside. The phase 3 gate checks them.

A forecaster answers each window once. It checks its sources when the window opens. It analyses only if a source is NEW or CHANGED, so the "What changed" list can show something only from the second window on. Two consecutive windows are therefore the minimum, and a market gets two only if a UTC midnight falls between `openAt` and `closeAt - 5400`.

### 3.3 When the real feeds change

The two feeds, read on 2026-12-10 at 10:29 UTC (20 entries each):

| Feed | 20 entries span | Gap with no entry |
| --- | --- | --- |
| nodejs/node main | 2026-12-09 08:02Z to 2026-12-10 09:49Z (about 26 h; 0.77 commits an hour) | 2026-12-09 23:29Z to 2026-12-10 07:49Z (8 h 20 min) |
| vercel/next.js canary | 2026-12-09 12:42Z to 2026-12-10 09:55Z (about 21 h) | after the `v16.6.0-canary.11` release commit at 2026-12-09 23:18Z there are only two entries (00:04Z, 01:03Z) before 09:41Z |

Both are quiet between about 00:00 and 07:00 UTC. A second check taken at 02:00 UTC would very likely see little or nothing new. So the second window should be checked in European working hours: from about 09:00 UTC.

### 3.4 Choosing `closeInSeconds` and T0

Requirements, and the choice that meets them:

| Requirement | Condition | Choice |
| --- | --- | --- |
| At least two windows close while the market is OPEN | A UTC midnight M with `openAt + 30 min <= M <= closeAt - 5400` | M = 00:00 UTC, `openAt` = 22:30 UTC |
| A source change can show in "What changed" | The first and second checks are far apart and the second falls in active hours | First check about 23:30Z (M minus 30 min), second at `closeAt - 5400` = 10:00Z: 10 h 30 min apart |
| Settlement fits before `hardDeadline` | Section 3.5 | 9 h of slack for q1, 10 h for q2 |

Day D is 2026-12-13 and D+1 is 2026-12-14. Hence `closeInSeconds` = 46800 (13 h), T0 = 17:30 UTC on D, and:

```
T0 + 14400 + 3600 + 46800 = T0 + 64800 s = T0 + 18 h  ->  closeAt = D+1 11:30 UTC (2026-12-14)
openAt = T0 + 5 h = D 22:30 UTC (2026-12-13)
```

**Allowed T0.** `openAt + 30 min <= 00:00` gives T0 <= 18:30 UTC. The market may be created earlier if `closeInSeconds` is raised to keep `closeAt` at about 11:30 UTC the next day: `closeInSeconds = (D+1 11:30 - T0) - 18000`. Example: T0 = 15:30 gives 54000. A `closeAt` between 10:30 and 12:30 UTC keeps the second check in active hours. The world file as built has 46800, which is right for the decided T0 of 17:30; with any other T0, edit both `closeInSeconds` values before the create phase. D is a Sunday, so D+1 is a Monday morning in Europe, when both projects commit most.

### 3.5 Settlement against `hardDeadline`

```
proposalDeadline = closeAt + 120
hardDeadline     = proposalDeadline + resultChallengeWindow 14400
                   + maxRounds 3 x (commit 3600 + reveal 3600 + appeal 3600) + 60
                 = closeAt + 120 + 14400 + 32400 + 60 = closeAt + 46980  (13 h 3 min)
```

| Market | Path | Time after `closeAt` |
| --- | --- | --- |
| A (q1) | propose within one tick (about 10 s); `challengeEnd` = proposal + 14400 (a new proposer has credit 0, so the window is not shortened); keeper finalizes within one tick | FINAL at about +14420 s = 4 h 0 min 20 s. Slack to `hardDeadline`: 32560 s = 9 h 3 min |
| B (q2) | propose (+10 s); challenge (+20 s); round 1: commit to +3620, reveal to +7220, `settleRound` at +7220, appeal window to +10820, `finalizeDispute` at +10820 | FINAL at about +10830 s = 3 h 0 min 30 s. Slack: 36150 s = 10 h 2 min |

The proposal window is only 120 s. A proposer that is rate-limited for two minutes at `closeAt` loses the market to `finalizeTimeout` (INVALID). Section 6 therefore asks for a high read limit around `closeAt`.

### 3.6 The worked timeline (`createMarket` at 17:30 UTC on 2026-12-13)

The table assumes `createMarket` lands at 17:30. Phase 2 only starts the supervisor at 17:30: it starts juror-1 and then creator-1, each after its onboarding (faucet, register, join role), so `createMarket` lands some minutes later. Phase 2 records the actual `openAt` and `closeAt`. **Every later clock time in this plan (the gates and windows of phase 3, the checks, the proposal check and the outcome check of phase 4, the restart deadlines, the read-limit window) is to be recomputed from those recorded values**, each as an offset from `openAt` or `closeAt` as the tables show. The bound stays: `createMarket` must land by 18:30 UTC (section 3.4). The DAILY window at UTC midnight does not move.

```
12-13 17:30  T0         createMarket q1, q2                  state PENDING
12-13 22:30  openAt     keeper calls open; the API plans the 2 windows per market
12-13 23:30  DAILY opens         forecaster: check 1 (sources NEW), answers both markets
12-14 00:00  DAILY deadline      window 1 closes, root stored
12-14 10:00  PRE_CLOSE opens     forecaster: check 2 (sources CHANGED), answers both markets
12-14 10:30  PRE_CLOSE deadline  window 2 closes; keeper anchors roots; forecaster skips the snapshots (section 4.3)
12-14 11:30  closeAt             proposer-1 proposes YES on q1, q2 (before 11:32)
12-14 11:30:20                   challenger-1 challenges q2; juror-1 and juror-2 commit
12-14 12:30                      q2 reveal phase; both jurors reveal
12-14 13:30  q2 reveal ends      keeper settles round 1
12-14 14:30  q2 appeal ends      keeper finalizes the dispute -> FINAL; traders redeem
12-14 15:30  q1 challenge ends   keeper finalizes unchallenged -> FINAL; traders redeem
12-15 00:33  hardDeadline        (nothing should be left to do)
```

---

## 4. The world and the roster

Files, kept outside both repositories (they hold no secret):
- `fleet.testnet-d1.json`: a copy of `fleet.testnet.config.json` with `platform.apiUrl` set to the public API, the 11-agent roster (the three new agents appended, so the first 8 wallet slots do not move), `fleet.world` set to the world below, `fleet.tickMs` 10000, `runtime.repo` null (the `BLINK_RUNTIME_REPO` variable supplies it), `fund.minEth` 0.003 and `fund.maxTotalEth` 0.04.
- `world.testnet-d1.json`: the world below.

### 4.1 Roster

| Slot | Agent | Role | Acts in |
| --- | --- | --- | --- |
| 0 | creator-1 | creator | create |
| 1 | juror-1 | juror | create (stakes), settle (votes) |
| 2, 3 | maker-1, maker-2 | maker | trade |
| 4, 5 | trader-1, trader-2 | trader | trade, settle (redeem) |
| 6 | forecaster-1 | forecaster | trade (window 1), settle (window 2) |
| 7 | keeper-1 | keeper | trade (open), settle (finalize) |
| 8 | proposer-1 | proposer | settle |
| 9 | challenger-1 | challenger | settle |
| 10 | juror-2 | juror | trade (stakes), settle (votes) |

`fund.maxTotalEth` is sized as 11 agents x 0.003 ETH = 0.033 ETH, plus a margin of 0.007 ETH for a top-up after a partial run, which keeps it under the 0.04 ETH cap. At the current gas price (0.006 gwei) one agent's whole run costs a small fraction of 0.003 ETH; the minimum is there for a gas spike. The keeper sends the most transactions, including up to 7 `distributeFees` calls on the 7 existing FINAL test markets on its first run (they have `feesDistributed` false); that is expected.

### 4.2 The two markets

Both are class B, `maxPairs` 30, `closeInSeconds` 46800. Resolution text is checked by `parseMarketSpec`; the titles are unique.

| | q1 (market A) | q2 (market B) |
| --- | --- | --- |
| Title | Will the Node.js main branch get at least 3 new commits before this market closes? | Will Next.js publish a new canary release before this market closes? |
| Source | `https://github.com/nodejs/node/commits/main.atom` | `https://github.com/vercel/next.js/commits/canary.atom` |
| YES means | At least 3 commits on main with a commit time after the market's `openAt` and at or before its `closeAt` | A commit on canary whose title is a version ending in `-canary.N`, with a commit time in the same period |
| Why resolvable | The feed lists the 20 newest commits with their times. Over 13 h the expected count is about 5 to 12, bursty (0.77 commits an hour, section 3.3), so 3 is reachable and fewer than 20, which the feed can show. The text also allows the branch history on github.com when the feed no longer reaches back. | Release commits are titled with the version (for example `v16.6.0-canary.11`). The same fallback applies. |
| Makers' belief (YES) | 7500, 7350 | 5500, 5350 |
| Traders' belief (YES) | 9000, 8800 | 7800, 7500 |
| forecaster-1 | 8000 | 5500 |
| proposer-1 | outcome YES | outcome YES, no `appeal` |
| challenger-1 | outcome YES (same as proposer-1, so does not challenge) | outcome NO (opposite of proposer-1, always disputes) |
| juror-1, juror-2 | outcome YES | outcome YES; all outcomes are set from the real feeds before settle (section 7, phase 4) |

The trader fills when its belief beats the cheapest quote by at least 500 bps. A maker quotes its belief plus 300 bps. So on q1 the cheapest quote is 7350 + 300 = 7650 and trader-1 has 9000 - 7650 = 1350 bps of edge, trader-2 8800 - 7650 = 1150; on q2 the cheapest is 5650, edges 2150 and 1850. Both traders pass the gate. A fill costs 10 shares x price (about 7.65 and 5.65 bUSD) plus a 1 percent fee; each wallet holds 1000 bUSD from the faucet.

The creator's capacity is not binding: with juror-1 staked the juror security bound allows (5000 tokens x 1 bUSD / 2) x 10000 / 20000 = 1250 pairs, against 60 wanted (the bound is 1000 pairs even before juror-1 stakes).

### 4.3 How the agents read the sources

By default `examples/agents/src/main.ts` builds `fixtureFetcher(world)`: the reference process reads a source page only from the files its world lists, and answers `NOT_IN_WORLD` for any other URL. The operator's explicit opt-in is `BLINK_SOURCE_FETCHER=https` (merged in #59). The private env file sets it, the supervisor passes its environment on to every agent process, and each process then builds `httpsFetcher()` with its defaults. Every process logs `source_fetcher` once at start (the fetcher in use, no URL), which phase 3 checks. The forecaster then reads the real feed URLs at its first check (about 23:30Z) and its second (about 10:00Z), so it sees each feed as it was at those times. The spec's `sources` name the same URLs, which is what the market shows.

The guards, briefly (the full list is in the reference agents' README, "Where the pages come from"):
- It judges the URL and every address the name resolves to before connecting, refuses addresses that are not publicly routable and the host machine's own subnets, judges each redirect again (at most 3), allows one read 10 seconds and a body of 4 MiB, and sends no `User-Agent` and no cookie.
- It never uses a proxy: a process started with `HTTPS_PROXY`, `https_proxy`, `HTTP_PROXY`, `http_proxy` or `NODE_USE_ENV_PROXY` set stops with `PROXY_CONFIGURED`. Phase 0 checks that none is set.
- A slow read can hold up the other roles of the same process, so the forecaster must run in a process of its own. The fleet already starts one process per agent, and `forecaster-1` has only that role.
- Fetched text is data. The fixture model answers from the world and passes the page to no model, so a page cannot steer an agent here.

What the world still holds: each question keeps its `sources` entry for the feed URL. The entry's key gives the forecaster its watch list; its file name is a placeholder that `https` never reads, so no local file is needed.

Consequences:
- The feeds are served as `application/atom+xml` (section 4.4), which the check does not read as text: its fingerprint is the hash of the raw bytes, so any byte change in a feed counts as CHANGED. Two downloads a few seconds apart on 2026-12-12 were byte-identical for the Node feed, so a feed does not change on its own.
- A feed that cannot be read (a GitHub failure or rate limit) shows as UNREACHABLE with a code, keeps its old record, and fakes no change. The `forecast_decision` line counts the unreachable sources.
- The forecaster's probability is the fixed belief of the world, so the consensus line stays flat even when sources change. What the live pages can show is the changed source, not a moved consensus.

### 4.4 Archiving the changed sources: a known limitation of this run

When a source is CHANGED, the forecaster archives its bytes only if the media type is one of the five that `/v1/content` accepts (`application/json`, `text/plain`, `text/csv`, `text/html`, `application/pdf`) and the body is at most 1 MiB (`snapshotRefusal`, `SNAPSHOT_MEDIA_TYPES` and `SNAPSHOT_MAX_BYTES` in `examples/agents/src/lib/note.ts`; the content route's `CONTENT_MEDIA_TYPES` list is the same five). Anything else is not uploaded: the note item has `snapshot: null` and the log has `snapshot_skipped` with reason `MEDIA_TYPE`.

Checked on 2026-12-12 with `curl -I` and with `httpsFetcher` itself:

| Feed | Status | `Content-Type` | Size |
| --- | --- | --- | --- |
| `https://github.com/nodejs/node/commits/main.atom` | 200 | `application/atom+xml; charset=utf-8` | about 31 KB |
| `https://github.com/vercel/next.js/commits/canary.atom` | 200 | `application/atom+xml; charset=utf-8` | about 65 KB |

The size is fine; the media type is not in the list. So in this run **a CHANGED feed is not archived**: every changed-source item has `snapshot: null`, and phase 4 logs `snapshot_skipped` (`MEDIA_TYPE`, `application/atom+xml`) instead of an upload. This is expected, not a fault of the run, and no code changes for it. The change itself is still detected, named in the note with its fingerprint and shown as a changed source; what is missing is the archived copy that would let a reader check the old page. A fix would be a change to the agent (archive such a feed as `text/plain`) or to the content route (accept the type), and is outside this plan.

---

## 5. The dispute on testnet: quorum arithmetic

Level 0 of an arbitration needs `committedWeight >= totalStakeAt(snapshot) x quorumBps[0] / 10000` (`BlinkResolution.settleRound`), with `quorumBps` = 2000, 3000, 4000, 5000 for levels 0 to 3. A juror's weight is `min(stakeAt(snapshot), slashableStake)`. The snapshot is taken when the round starts (the block before the challenge).

Read on Base Sepolia at block 69881738 (2026-12-10 10:23 UTC):

```
BlinkJurors.totalStaked()        4000 tokens   (four faucet claims of 1000; the holders were not identified)
faucet claim (CLAIM_TOKEN)       1000 tokens per address per day (read from the deployed faucet)
juror-1, juror-2 after onboarding   each stakes its whole balance: 1000 tokens

total at the snapshot            4000 + 1000 + 1000                 = 6000
level 0 quorum                   6000 x 2000 / 10000                = 1200
juror-1 alone                    min(1000, 1000)                    = 1000   (1000 < 1200: quorum is missed)
juror-1 and juror-2 together     1000 + 1000                        = 2000   (33.3 percent of 6000)
the contract's test              committedWeight < quorum  ->  2000 < 1200  ->  false  ->  quorum is met
```

**Both fleet jurors must commit.** With one juror the run would sit exactly on the line: a total of 5000 gives a quorum of 1000, which juror-1 meets with zero margin (any other stake before the snapshot breaks it). With two the margin is real, but neither juror can meet quorum alone, so the round passes only if both commit in the same round. The tolerance: the quorum holds while the total stays at or below 2000 / 0.2 = 10000 tokens, so up to 8000 tokens of other stake (4000 are there today) can enter before the snapshot. If other holders vote too, their weight helps quorum, but their votes could also decide the outcome. A juror that crashes or stops before it commits turns the round into a restart (below); the restart gives both another round, 7200 s later.

**What happens if quorum is missed.** `settleRound` marks the round restarted and starts another one at the same level. Each restart costs commit + reveal = 7200 s.

```
challenge at closeAt + 20 s
settleRound at +7220, +14420, +21620, +28820, +36020, +43220   six restarts fit
round 7 would end at +50420  > hardDeadline (+46980)
keeper: finalizeTimeout at +46980 -> market B INVALID
```

At the timeout the proposer's bond is returned, the challenger's bond (5 percent of 30 pairs = 1.5 bUSD) is forfeited to the juror stakers, and every share redeems at half a unit. This is issue #28 item 2. Outcome for the run: market B ends INVALID at `closeAt` + 13 h 3 min (2026-12-15 00:33 UTC) instead of at +3 h, and q2 shows INVALID. It is a valid test result, but not the dispute path the run is for.

**Appeals cannot work with the fleet's jurors.** An appeal starts level 1: quorum 30 percent (1800 tokens of 6000), and the round admits only jurors with credit of at least 5 (`roundCreditThreshold[1]`; the threshold is active because 7 markets are FINAL, above `phaseInFinalizedMarkets` 3). juror-1 and juror-2 have credit 0, so `commitVote` reverts `InsufficientCredit`. Every appealed round would restart until the timeout (issue #28 item 7). So no agent has `appeal: true` in this world.

Cost of the second juror: one more wallet, 0.003 ETH, 100 bUSD role stake, and an 11th process.

---

## 6. Prerequisites

| # | Need | Check (no secret printed) |
| --- | --- | --- |
| 1 | Funder wallet with at least 0.034 ETH on Base Sepolia (11 x 0.003 = 0.033 plus gas for 11 sends). 0.05 is comfortable. | `npm run fund -- --dry-run` prints the plan and the funder address; a read-only `eth_getBalance` of that address (phase 0, step 2) must show at least 0.034 ETH. The real run refuses with `FUNDER_INSUFFICIENT` otherwise. |
| 2 | `BLINK_FLEET_RPC_URL`: an HTTPS endpoint for chain 84532. The primary is the public Base Sepolia endpoint, which allows an `eth_getLogs` over at most 200 blocks (`eth_getLogs is limited to a 200 range`); the private env file sets `BLINK_LOG_BLOCK_RANGE=200` to match. The provider needs no wide log range: the bounded event reads change (PR #73, issue #57) makes every agent read events in chunks of `BLINK_LOG_BLOCK_RANGE` blocks, forward from the head at which that agent's state was created, so nothing reads back to the deployment's start block. The fallback is a keyed provider (name and key stay in the private env file). Its free tier allows 10 blocks per `eth_getLogs`, so switching to it also needs `BLINK_LOG_BLOCK_RANGE=10`. The catch-up after a stop is `BLINK_LOG_BLOCK_RANGE` blocks per chunk and `BLINK_LOG_CHUNKS_PER_TICK` (default 20) chunks per tick: the 9.5 hour idle gap is about 17,000 blocks, which is 86 chunks (about 5 ticks) at 200 and 1,700 chunks (about 14 minutes of ticks) at 10. A juror runs two scans that share the budget, so for it the same gap is about 172 chunks at 200 (about 9 ticks) and about 3,400 chunks at 10 (about 171 ticks). While a scan lags, creations, deposits and appeals wait (`chain_scan_behind`), and so do a juror's settlement of a finished dispute and its recovery of a re-sent vote (commit and reveal do not wait). Phase 4 uses no creation, deposit or appeal, and the settlement of the dispute comes hours after its start, so a lag there only delays `settled_vote`, never the dispute itself (in phase 3 a lag after the 5 hour idle gap delays the makers' deposits by a few ticks); if the catch-up is slow, raise `BLINK_LOG_CHUNKS_PER_TICK`. | The log-range check in phase 0: one `eth_getLogs` over exactly 200 blocks must return a result. |
| 3 | Read limit. The default is `60,1` per client IP; all agents share one. The operator raises `API_PUBLIC_READ_LIMIT` to `600,20` from 2026-12-13 22:00 UTC to 2026-12-14 16:00 UTC. That covers phase 3 (22:15 to 00:15), the idle hours, and all of phase 4 (09:45 to about 15:45), including the 120 s proposal window at `closeAt`. Phase 2 (two agents, 17:30) runs at the default. If settlement runs past 16:00 (for example after a restarted round), ask the operator to extend the window. Phase 5 posts on #33 that the run has ended. | `backoff` and `tick_error` counts after each phase. |
| 4 | Runtime version. A Blink checkout of `main` at commit `ef72ddf`, which includes both #59 (`BLINK_SOURCE_FETCHER`) and the bounded event reads change (PR #73, issue #57); the confirmation-depth change (PR #76) is not part of this run, and the statements of this plan about `STATE_NEW_WALLET_USED` and scan waiting are as of `ef72ddf`. `examples/agents` also accepts `BLINK_RPC_ALLOW_REMOTE=1`, reads `BLINK_AGENT_TICK_MS` and has the event-driven forecaster (note, watch list, snapshots). Do not start from a commit that lacks either: without #73 the agents read from the deployment's start block and fail on the 200-block limit; without #59 they cannot read the real feeds. Record the commit. Install with `pnpm install`. | `grep -l BLINK_LOG_BLOCK_RANGE examples/agents/src/lib/env.ts` and `grep -l BLINK_SOURCE_FETCHER examples/agents/src/main.ts` both print a file; `node --import tsx examples/agents/src/main.ts` stops with `MISSING_ENV`, not an import error. |
| 5 | Fleet checkout, `npm ci`, Node 22 (the fleet's `engines`). | `npm run check` in the fleet repository. |
| 6 | A freshly generated mnemonic (already in the private env file). Not reused. | The fleet refuses a public or invalid mnemonic. |
| 7 | The API serves the freshness routes for the reading steps of section 8 (#44 and #47). They are deployed: the freshness route answered 200 on 2026-12-12. The run itself does not need them. | `GET /v1/markets/<id>/freshness` answers 200. |

---

## 7. Phases

**Conventions.** Replace the placeholders in angle brackets. All commands run from the fleet checkout, so `run/state`, `run/logs` and `run/summary.json` land in its git-ignored `run/` directory. **Never delete `run/state`** (an agent's state directory, `run/state/<agent>`) at any time during the run: it holds each agent's resume record, its event-read cursors and the forecaster's source fingerprints. A new state starts its event reads at the head of that moment, so after a deletion the agent would no longer look for what its wallet did earlier. A restart with a deleted state for a wallet that has already sent a transaction therefore stops with `STATE_NEW_WALLET_USED` (as of `ef72ddf`; a `fatal`, not restarted by the supervisor), unless `BLINK_LOG_FROM_BLOCK` is set; the deployment's start block (`startBlock` of `GET /v1/deployment`) is always a safe value, and the catch-up then takes several ticks. Never run two supervisors for the same agent at once (two processes on one wallet clash on nonces).

```bash
FLEET=<fleet checkout>            RUNTIME=<Blink checkout>
PRIVATE_ENV=<private env file>    CONFIG=<path>/fleet.testnet-d1.json
# Runs a command with the private env sourced, the funder key removed and the runtime set.
withenv() { ( set -a; . "$PRIVATE_ENV"; set +a; unset BLINK_FLEET_FUNDER_KEY; export BLINK_RUNTIME_REPO="$RUNTIME"; "$@" ); }
cd "$FLEET"
```

**After every phase** (the fleet's own report does not count these):

```bash
cp run/summary.json run/summary.<phase>.json
jq -Rr 'fromjson? | select(.event=="tick_error" or .event=="backoff") | [.agent,.event,(.code // "")] | @tsv' \
  run/logs/*.jsonl | sort | uniq -c | sort -rn           # error and rate-limit counts
jq -Rr 'fromjson? | select(.event=="fatal") | [input_filename, .code] | @tsv' run/logs/*.jsonl   # must be empty
jq -Rr 'fromjson? | select(.event=="chain_scan_behind" or .event=="chain_scan_caught_up" or .event=="log_range_refused") | [.agent,.event] | @tsv' \
  run/logs/*.jsonl | sort | uniq -c       # a scan that lagged and caught up is fine; log_range_refused must be absent
```

### Phase 0. Dry run (no transaction)

When: any time before T0. About 10 minutes.

```bash
# 1. World validation (the fleet's own rules)
node --input-type=module -e "
import { readFileSync } from 'node:fs'; import { validateWorld } from './src/world-validate.mjs';
const r = validateWorld(JSON.parse(readFileSync(process.argv[1], 'utf8'))); console.log(JSON.stringify(r)); process.exit(r.ok ? 0 : 1)" <path>/world.testnet-d1.json

# 2. Preflight and roster (reads only). Expect AGENTS_UNFUNDED until phase 1 has run.
withenv node src/run.mjs --config "$CONFIG" --dry-run
withenv npm run fund -- --config "$CONFIG" --dry-run
#    Funder balance (read-only): the dry run prints the funder address. Prints the balance in ETH.
withenv bash -c '
rpc() { curl -s -X POST "$BLINK_FLEET_RPC_URL" -H "content-type: application/json" -d "$1"; }
raw=$(rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getBalance\",\"params\":[\"<funder address printed by the fund dry run>\",\"latest\"]}" | jq -r .result)
node -e "console.log(Number(BigInt(process.argv[1])) / 1e18)" "$raw"'

# 3. The endpoint must serve one eth_getLogs over exactly 200 blocks, the most an agent asks for
#    (prints a count or an error message, never the URL). The window is the 200 blocks ending at the
#    current head: eth_blockNumber gives the head, fromBlock = head - 199, toBlock = head.
withenv bash -c '
rpc() { curl -s -X POST "$BLINK_FLEET_RPC_URL" -H "content-type: application/json" -d "$1"; }
head=$(( $(rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_blockNumber\",\"params\":[]}" | jq -r .result) ))
printf -v from "0x%x" $(( head - 199 )); printf -v to "0x%x" "$head"
rpc "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"eth_getLogs\",\"params\":[{\"address\":\"<BlinkMarkets address from GET /v1/deployment>\",\"fromBlock\":\"$from\",\"toBlock\":\"$to\"}]}" \
  | jq "if .error then .error.message else (.result | length) end"'
#    A fallback provider is tested the same way with the window head - 9 (10 blocks).

# 4. Every agent wallet must be unused (read-only): the nonce is 0 before phase 1. Pass the 11
#    addresses that the roster of step 2 prints. A wallet that has sent a transaction makes a new
#    state stop with STATE_NEW_WALLET_USED (section 9).
withenv bash -c 'for a in "$@"; do
  curl -s -X POST "$BLINK_FLEET_RPC_URL" -H "content-type: application/json" \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getTransactionCount\",\"params\":[\"$a\",\"latest\"]}" | jq -r ".result"
done' _ <address 0> <address 1> ... <address 10>      # every line must be 0x0

# 5. No proxy variable may be set for the agents (it stops them with PROXY_CONFIGURED); prints names only
withenv bash -c 'for v in HTTPS_PROXY https_proxy HTTP_PROXY http_proxy NODE_USE_ENV_PROXY; do [ -z "${!v}" ] || echo "$v is set"; done'

# 6. Quorum precondition (read-only): totalStaked() of the generation's BlinkJurors (selector 0x817b1cd2),
#    printed in tokens. The address comes from GET /v1/deployment.
withenv bash -c '
rpc() { curl -s -X POST "$BLINK_FLEET_RPC_URL" -H "content-type: application/json" -d "$1"; }
jurors=$(curl -s "<api url>/v1/deployment" | jq -r .deployment.generation.jurors)
raw=$(rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_call\",\"params\":[{\"to\":\"$jurors\",\"data\":\"0x817b1cd2\"},\"latest\"]}" | jq -r .result)
node -e "console.log(String(BigInt(process.argv[1]) / 10n ** 18n))" "$raw"'
```

Pass: the world is `{"ok":true,"errors":[]}`; the roster prints 11 agents with distinct addresses; the fund dry run shows 11 top-ups of 0.003 ETH, total 0.033 ETH, under the 0.04 cap; the 200-block `eth_getLogs` returns a result (a count, often 0, since a window of 200 blocks seldom holds a log of the generation), not an error message such as `eth_getLogs is limited to a 200 range`; all 11 wallet nonces are `0x0`; no proxy variable is set; `totalStaked()` is 4000 tokens (record the value; above 4000 means other stake has entered, see section 5).

Local rehearsal of this phase (2026-12-10, with the 10-agent roster of that date) with a throwaway mnemonic and the public RPC, which needs no secret: the roster printed, the preflight passed against `p2-alpha-1` (chain 84532), and the dry run ended with `AGENTS_UNFUNDED` and exit 1, as expected for empty wallets; the fund dry run planned 10 top-ups, 0.03 ETH in all. **Status (2026-12-12): phase 0 was run on the real roster with the private env file and passed.** The roster printed 11 distinct agents, the 200-block `eth_getLogs` was answered, all 11 nonces were 0, no proxy variable was set, and `totalStaked()` read 4000 tokens.

### Phase 1. Fund (sends transactions; approved 2026-12-12)

When: any time before T0, after phase 0. About 5 minutes. 11 plain ETH transfers.

```bash
( set -a; . "$PRIVATE_ENV"; set +a; export BLINK_RUNTIME_REPO="$RUNTIME"; npm run fund -- --config "$CONFIG" )
withenv node src/run.mjs --config "$CONFIG" --dry-run     # now exits 0
```

Pass: 11 `funded` lines, no `FUND_*` code, the second command exits 0 listing every agent with at least 0.003 ETH. Re-running only tops up wallets below the minimum.

**Status (2026-12-12): phase 1 was run.** It funded 11 wallets with 0.003 ETH each, and the dry run then exited 0. One earlier dry run printed `FLEET_START_FAILED` once and passed on the next try (the preflight alone was fine); it is recorded as a transient start failure.

### Phase 2. Create (sends transactions; approved 2026-12-12)

Start at 17:30 UTC on 2026-12-13 (section 3.4); `createMarket` lands a few minutes later, and its time is T0 (section 3.6). About 25 minutes of run time, two agents.

```bash
withenv node src/run.mjs --config "$CONFIG" --agents juror-1,creator-1 --seconds 1500
```

juror-1 starts first: faucet claim, register, join JUROR (100 bUSD), stake 1000 tokens. creator-1 follows: faucet claim, register, join CREATOR, upload the specs, approve the bond, `createMarket` x 2 (the class B template is already registered, so no registration transaction). Stop early (Ctrl-C) once both `market_created` events are in.

Pass:
- `juror_staked` with amount `1000000000000000000000`; `market_created` for q1 and q2, no `cap_exhausted`.
- `GET /v1/markets?limit=100` lists two class B markets in state PENDING. Their `openAt` is T0 + 18000 (±1 min), `closeAt` is T0 + 64800 (±1 min), `maxPairs` 30, `hardDeadline` = `closeAt` + 46980. These match the arithmetic of section 3.
- Both markets' `specUri` resolve; the exit code is 0.
- Each of the two processes logs exactly one `source_fetcher` line with `fetcher` `https`.
- Record the market ids, the actual `openAt`, `closeAt` and `hardDeadline`, and re-read `totalStaked()` (should now read 5000; juror-2 stakes in phase 3). Then recompute every later clock time of phases 3 and 4 from them (section 3.6); `createMarket` must have landed by 18:30 UTC.

Stop here. Nothing runs until `openAt` (5 h).

### Phase 3. Trade (sends transactions; approved 2026-12-12)

Times in this phase and in phase 4 assume `createMarket` at 17:30 (section 3.6); recompute them from the recorded `openAt` and `closeAt`. Start 22:15 UTC on 2026-12-13 (15 minutes before `openAt`), stop 00:15 UTC (2 h, so the first window closes at 00:00 inside it). Read limit raised from 22:00 (section 6, prerequisite 3). Ten agents (not the creator); juror-2 joins here and stakes while it onboards.

```bash
withenv node src/run.mjs --config "$CONFIG" \
  --agents juror-1,juror-2,maker-1,maker-2,trader-1,trader-2,forecaster-1,keeper-1,proposer-1,challenger-1 --seconds 7200
```

Start order is the supervisor's (juror, proposer, challenger, forecaster, maker, trader, keeper). The nine agents that are new here onboard one after another (faucet, register, join role, API key, about a minute each, done by about 22:25), then the makers deposit 100 bUSD each. At 22:30 the keeper opens both markets. The traders join TAKER, post RFQs and fill.

Gates and pass criteria:

| When | Check | Pass |
| --- | --- | --- |
| 22:20 | each agent that has started has exactly one `source_fetcher` line with `fetcher` `https` for this start (juror-1 also has one from phase 2), and no `fatal` (`PROXY_CONFIGURED`, `INVALID_ENV`, `STATE_NEW_WALLET_USED`). Agents start one by one, so a line is still missing for an agent that has not started | yes |
| about 22:30 | the full set: all 10 agents of this phase have their line, and with the creator's line from phase 2 all 11 agents have logged `https` | yes |
| 22:35 | `open` logged by keeper-1 for both markets; `GET /v1/markets` shows OPEN | yes |
| 22:40 | `GET /v1/markets/<id>/forecast-windows` for each market | 2 windows each: a DAILY with deadline 00:00 UTC next day (opens 23:30) and a PRE_CLOSE with deadline `closeAt - 3600` (opens `closeAt - 5400`). If the PRE_CLOSE times differ, the operator's schedule is not the default: recompute section 3.4 now and tell the user before 23:30. |
| 22:45 | `deposited` (2), `quote_posted`, `filled` | 4 `filled` (two traders x two markets), distinct digests, each with a `txHash`; no `fill_missed`. Re-read `totalStaked()`: 6000 tokens (juror-2 has staked) |
| 23:35 | `forecast_decision` then `forecast_submitted` for each market (first window) | `cold_start` / analyse, unreachable 0 (both feeds were read over the network), 2 submissions, no `forecast_refused` |
| 00:05 | the first window is CLOSED with a root | `GET /v1/forecast-windows/<id>` shows a root |
| end | summary invariants | `ok`; "an agent never onboarded" absent |

Expected tick counts: 0 to a few `tick_error` and `backoff` per agent per hour with the limit raised. Without the raise expect many `backoff` (the fleet's local measurement at 60,1 was a 429 within 20 s at a 2 s tick); that is slower but correct. A `NO_USABLE_QUOTE` or `no_edge` is a belief problem, not an outage.

Stop with Ctrl-C (the supervisor stops agents, writes the summary). The market stays OPEN until 11:30; makers' quotes expire in 30 s and `makerStop` voids the rest.

### Idle: 00:15 to 09:45 UTC

Nothing runs. Do not delete `run/`.

### Phase 4. Settle (sends transactions; approved 2026-12-12)

Start 09:45 UTC on 2026-12-14 (D+1), stop about 15:45 UTC (recompute from the recorded `closeAt`, section 3.6). Eight agents. The read limit is raised until 16:00 (section 6, prerequisite 3); ask the operator to extend it if the recomputed settlement runs near 16:00.

```bash
withenv node src/run.mjs --config "$CONFIG" \
  --agents forecaster-1,keeper-1,proposer-1,challenger-1,juror-1,juror-2,trader-1,trader-2 --seconds 21600
```

| When (UTC) | Check | Pass |
| --- | --- | --- |
| 10:05 | forecaster-1 second check | `forecast_decision` with `reason` `change` for at least one market (a source CHANGED), `forecast_submitted` for both |
| 10:35 | window 2 closed; changed sources are not archived (section 4.4) | `GET /v1/markets/<id>/forecast-windows` shows two CLOSED windows with roots; keeper-1 `anchor` events; for each CHANGED feed one `snapshot_skipped` with reason `MEDIA_TYPE` and `mediaType` `application/atom+xml` (the feeds are served as `application/atom+xml`, which `/v1/content` does not accept, so no snapshot is uploaded: a known limitation of this run, not a failure); no `snapshot_upload_failed` |
| 11:15 (`closeAt` - 15 min), re-check at 11:25 | **Outcome check** (below) | beliefs match the feeds as counted at the check, or the world was edited and the supervisor restarted before `closeAt` |
| 11:20 | re-read `totalStaked()` | 6000 tokens (if above, see section 5) |
| 11:30 to 11:32 | `proposed` for both markets (proposer-1) | before `proposalDeadline`; `GET /v1/markets` shows PROPOSED |
| 11:31 | `challenged` for q2 only (challenger-1); `committed` (juror-1 and juror-2) | q2 DISPUTED; q1 stays PROPOSED |
| 12:31 | `revealed` (juror-1 and juror-2) | yes |
| 13:31 | keeper-1 `settle_round` for q2 | round settled, not restarted: this is the quorum proof (committed 2000 of 6000, quorum 1200) |
| 14:31 | keeper-1 `finalize_dispute`; q2 FINAL; `redeemed` | `finalOutcome` as the jurors voted |
| 15:31 | keeper-1 `finalize_unchallenged`; q1 FINAL YES; `redeemed` | yes |
| after | `distribute_fees`, `settled_vote`; `claimed_rewards` may stay absent (a juror claims at 1 bUSD or when the 7-day stream ends) | |

**Outcome check (at `closeAt` - 15 min, repeated at about `closeAt` - 5 min).** The proposer, challenger and jurors answer from the world, not from the feed, so the world must say what the feed says, or the market settles to something the sources contradict. The challenger disputes whenever its outcome differs from the proposal, so it needs its own rule. Count the real result from a fresh download of each feed made at check time (the feeds' own `updated` times are ISO strings, which sort as text):

```bash
OPEN_AT=<openAt of the markets, unix seconds>
TMP=$(mktemp -d)
curl -fsS https://github.com/nodejs/node/commits/main.atom -o "$TMP/node-main-commits.txt"
curl -fsS https://github.com/vercel/next.js/commits/canary.atom -o "$TMP/nextjs-canary-commits.txt"
python3 - "$TMP" "$OPEN_AT" <<'PY'
import re, datetime, sys
tmp, open_at = sys.argv[1], int(sys.argv[2])
t = datetime.datetime.fromtimestamp(open_at, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
for name in ('node-main-commits', 'nextjs-canary-commits'):
    feed = open(f'{tmp}/{name}.txt').read()
    for entry in re.findall(r'<entry>(.*?)</entry>', feed, re.S):
        title = ' '.join(re.search(r'<title>(.*?)</title>', entry, re.S).group(1).split())
        updated = re.search(r'<updated>(.*?)</updated>', entry).group(1)
        if updated > t: print(name, updated, title[:80])
PY
rm -r "$TMP"
```

q1 is YES if at least 3 lines print for the Node feed; q2 is YES if any line for the Next.js feed has a title like `v16.6.0-canary.N`. After counting the real outcome of each question, set the `outcome` beliefs in the world like this: proposer-1, juror-1 and juror-2 get the real outcome; challenger-1 gets, on q1, the same outcome as proposer-1 (so q1 is not disputed) and, on q2, the opposite of proposer-1's (so q2 is always disputed). If the world already says this (as written: proposer-1, juror-1 and juror-2 YES on both, challenger-1 YES on q1 and NO on q2), change nothing. Otherwise edit the world, then stop and restart phase 4 with the same command; the restart must be done before `closeAt`, so that proposer-1 is running at the proposal. Count again at about `closeAt` - 5 min and edit and restart only if the count changed. The world records what the feed showed at the last check; any later difference (a commit landing after it) is recorded as a deviation, not acted on. The feed holds the 20 newest commits; if the Node feed no longer reaches back to `openAt`, the first line printed is the oldest it has and the count is a lower bound, which still decides YES.

Stop when both markets are FINAL and the traders have `redeemed` (about 15:45), or at `hardDeadline` - 1 h at the latest.

### Phase 5. Read back and record (no transaction)

About 30 minutes. Read each market (`GET /v1/markets/<id>`, `/v1/markets/<id>/forecast-windows`, `/v1/markets/<id>/freshness`), each agent's positions and logs, and the funder's remaining balance, then write the record of section 10. Post on #33 that the run has ended, so the operator can end the raised read limit (it is due to end at 16:00 on its own).

### Overall timeline

From 17:30 UTC on 2026-12-13 (phase 2) to about 15:45 UTC on 2026-12-14 (end of phase 4).

```
UTC      17:30   22:30        23:30  00:00                 10:00 10:30  11:30                       15:30
          |       |            |      |                      |     |      |                            |
phase     P2      P3 (22:15 to 00:15)  idle (00:15 to 09:45)  P4 (09:45 to 15:45) ---------------------->
market    PENDING OPEN ----------------------------------------------------------------------- closeAt
windows           '           DAILY--+ (23:30 to 00:00)       PRE_CLOSE--+ (10:00 to 10:30)
agents    2       10 agents   10 agents                      8 agents
limit     default raised from 22:00 ........................................................... to 16:00
q1 (A)                                                              PROPOSED 11:30 -> FINAL 15:30
q2 (B)                                                              DISPUTED 11:30 -> FINAL 14:30
          |<------- 5 h creation window ------>|<--------------- 13 h open ----------------->|<- up to 4 h ->|
```

---

## 8. How the run feeds gate G1 and the live pages

- **G1 (the API gate).** The teammate runs section 6 of the live freshness plan with a real `<market id>`. The run provides two real ids from the first minute after phase 2 (any id works for the CORS and header checks), and from 10:35 on 2026-12-14 (D+1) markets with two closed windows each, which is what the freshness route computes over. The freshness routes are already deployed, so the checks can use these markets as soon as they exist.
- **#52 (market page, `/markets/live/?id=N`).** Needs a market with answers, a consensus, a freshness line and changed sources. After 10:35 each run market has two answered windows from forecaster-1, and, if a source changed, a reported change with `witnesses` 1. The page shows host and path as text and no summary (the fixture model writes none), and no changed source has an archived copy (section 4.4). The consensus is one fixed number per market (8000 and 5500 bps), so the chart is flat.
- **#53 (list on `/markets`).** Shows live markets with mode and state, and one batch freshness request for the open ones among the 20 newest. The run gives 9 listed markets (7 old, 2 new), 2 of them open from 22:30 to 11:30, then PROPOSED, DISPUTED and FINAL rows.
- **What it cannot show.** A moving consensus, several forecasters (one agent), or a stale level (no window is left unanswered).

---

## 9. Risks and handling

| Risk | Handling |
| --- | --- |
| RPC limits: the public endpoint refuses an `eth_getLogs` over 200 blocks and may rate-limit or return 429s | The agents read in chunks of `BLINK_LOG_BLOCK_RANGE` (200 in the private env file); phase 0 log-range check; tick 10 s. `RPC_UNREACHABLE` or repeated `tick_error` means slow the tick (edit `fleet.tickMs` and restart) or switch to the keyed fallback provider, which needs `BLINK_LOG_BLOCK_RANGE=10` (section 6, prerequisite 2). |
| `LOG_RANGE_REFUSED` in a log (also logged as `log_range_refused`) | The node refused the chunk size. Lower `BLINK_LOG_BLOCK_RANGE` (200 to 10 on the fallback provider) in the private env file and restart the phase. Nothing was skipped: the cursor did not move. |
| `chain_scan_behind` in a log | An event read has not reached the head yet (after a stop, a slow node, or a low chunk budget). Creations, deposits and appeals wait until the scan catches up (`chain_scan_caught_up`), and so do a juror's settlement of a finished dispute and its recovery of a re-sent vote (commit and reveal do not wait); this is correct, not a fault. Count both lines per phase. If it does not catch up, raise `BLINK_LOG_CHUNKS_PER_TICK`. |
| An agent's state is deleted, or a wallet was used before | Never delete `run/state`. A new state starts its event reads at the current head, so for a wallet that already sent a transaction the process stops with `STATE_NEW_WALLET_USED` (a `fatal`, not restarted) unless `BLINK_LOG_FROM_BLOCK` is set; the deployment's start block is always safe, and the catch-up then takes several ticks. Phase 0 checks that every nonce is 0, so a fresh run never meets this. |
| API 429 (read limit 60,1 per IP) | The raise in section 6; agents back off by `Retry-After`. During onboarding a 429 on the wallet challenge is not retried by the runtime and stops that agent with a `fatal` code, which the supervisor does not restart: the cure is to run the phase again (idempotent). Phase 2 has two agents and a low rate on purpose. |
| Proposal window 120 s | Phase 4 starts with the raise; the proposer's tick is 10 s. If `proposed` is missing at 11:33, the market will end INVALID at the timeout: record it. |
| Quorum: both jurors must commit | Section 5: total 6000, quorum 1200, each juror 1000, so the round passes only with both. Re-read `totalStaked()` at 22:45 (6000) and at 11:20; a juror `fatal` before 11:31 must be fixed and the phase run again, or the round restarts. |
| Trader keeps retrying a full market | `maxPairs` 30 vs 20 filled. If `fill_missed` repeats, count it and stop the trader; follow-up issue. |
| The report is blind to `tick_error` and `backoff` | The log counts after each phase. A phase passes only if those counts are low and no `fatal` appears. |
| A feed read fails (GitHub unavailable, rate limit, a network guard) | The feed shows as UNREACHABLE with a code in `forecast_decision` and in the note, keeps its old record and fakes no change. Check the unreachable count at 23:35 and 10:05; if a check had both feeds unreachable, record it, since "What changed" then has nothing to show. A missing `source_fetcher` line for an agent that has not started yet at the 22:20 gate is not an alarm (agents start one by one). A line with another fetcher, or no line for an agent that is running at the full-set check at about 22:30, means the setting did not reach the agents: stop and fix the private env file. |
| Changed feeds are not archived (known limitation) | GitHub serves the feeds as `application/atom+xml`; `/v1/content` accepts only `application/json`, `text/plain`, `text/csv`, `text/html` and `application/pdf`. So each CHANGED feed logs `snapshot_skipped` (`MEDIA_TYPE`) and its note item has `snapshot: null` (section 4.4). The change is still detected and named; only the archived copy is missing. Record it. No code changes for it in this plan. |
| A feed changes on every read | The `atom+xml` fingerprint is the hash of the raw bytes, so a feed with a per-request element would read as CHANGED every window. Two downloads of the Node feed a few seconds apart were byte-identical on 2026-12-12; if both windows report CHANGED for a quiet feed, record it as a possible false change. |
| A source does not change between the two checks | Not a failure of the fleet. Record it; the second answer is then a carry-forward. The 10 h 30 min gap makes it unlikely. |
| Stopping and resuming | Stop with Ctrl-C or SIGTERM: agents finish their tick, the summary is written. State lives in `run/state/<agent>`; a restart resumes without repeating a creation, a fill or a vote (votes keep their salt in the state). Logs append across phases. `run/summary.json` is overwritten each phase, so copy it. One process per agent. |
| An agent crashes | The supervisor restarts it up to 3 times (5 s backoff x attempt). A `fatal` code is not restarted: read the code, fix the cause, run the phase again. Codes to expect after the changes of this plan: `PROXY_CONFIGURED` (unset the proxy variable), `INVALID_ENV:BLINK_SOURCE_FETCHER` or `INVALID_ENV:BLINK_LOG_BLOCK_RANGE` (fix the private env file), `STATE_NEW_WALLET_USED` (see above). |
| Another party acts on the markets (a proposer, a challenger, a keeper) | Benign `raced` logs. A foreign creation challenge before `openAt` would stall the market in PENDING; record it. |
| keeper-1 sends transactions on the 7 old FINAL markets | Expected: up to 7 `distributeFees` with zero pool. The keeper handles FINAL markets last in each tick, so a failure there cannot block the live markets; it would only show as `tick_error`. |
| A real feed disagrees with the scripted outcome | The outcome check at `closeAt` - 15 min and its re-check at `closeAt` - 5 min (section 7, phase 4); a later difference is recorded, not acted on. |
| The class B template turns out reviewed | `openAt` is T0 + 4 h; the market is open one hour longer; the plan holds (section 3.1). |
| Secrets | The env file is sourced in a subshell; the funder key is removed for every phase but fund; the fleet scrubs secrets from logs and prints only the RPC origin. Do not paste the commands' environment anywhere. |

---

## 10. What to record afterwards

In the delivery record (English; no host, path, account or tool detail):

- The Blink commit and fleet commit used, the generation, and the dates and UTC times of each phase.
- The market ids; for each: `openAt`, `closeAt`, `hardDeadline`, the final state and outcome, and the actual times of `open`, `proposed`, `challenged`, `settle_round`, `finalize_*`, against the expected times of section 3.6.
- Counts: transactions by agent and kind, fills, quotes, forecast submissions per window, windows closed, anchors, snapshots uploaded (none expected: section 4.4).
- What changed: per market, the sources reported CHANGED in window 2, and whether the live pages showed them.
- The quorum result: juror-1's committed weight, `totalStaked()` at the snapshot, whether the round settled or restarted.
- Redemptions: each trader's payout against its fills.
- Rates: `tick_error` and `backoff` counts per agent and phase, the read limit in force and when it was raised and restored, any `fatal`, any restart, any `chain_scan_behind` or `log_range_refused`, and which RPC (the public endpoint or the fallback) and `BLINK_LOG_BLOCK_RANGE` were in force.
- Cost: the funder's ETH before and after (amount only).
- Deviations from this plan and what limited verification (stated as facts, for example "phase 4 started 20 minutes late").
- Exit codes and invariant results of each phase's summary.
- Transaction hashes of one fill, one proposal, one dispute step and one redemption, for the explorer links on the demo.

---

## 11. Follow-up issues to open

1. **Blink: the trader keeps retrying a full market.** After `fill_missed` with `FILL_REJECTED_BEFORE_SEND` (probably `CapExceeded`) the trader tries the same market again until `RFQ_LIMIT_REACHED`. It should mark a full market as passed. Test first: a market with `maxPairs` 10 and two traders.
2. **Fleet repository: `scenarios/soak.json` and the world generator give proposer and challenger no `outcome`.** A run of the world as written ends every market INVALID. The generator should emit `outcome` beliefs for the proposer, challenger and juror, `sources` with files for the forecaster, and `maxPairs` of at least twice the trader quantity.
3. **Fleet repository: the report counts no `tick_error` or `backoff`** (150 to 200 per trader in step 0) and prints "no problems detected". Count both, per code, and fail the invariants above a threshold; align the event names in `src/report.mjs` with the runtime (`proposed`, `challenged`, `committed`, `revealed`, `open`, `finalize_*`).
4. **Comment on #28 (not a new issue):** with the fleet's two jurors the level 0 quorum needs both of them (1000 of 6000 each against a quorum of 1200); items 2, 7 and 8 matter for any run with few jurors.
5. **Blink: archive a changed feed served as `application/atom+xml`.** The reference agent skips the snapshot of a changed source whose media type `/v1/content` does not accept (section 4.4), so a run on real Atom feeds archives nothing. Decide whether the agent should archive such a page under an accepted type or the content route should accept the type; either needs its own design and review.

---

## 12. Not determined

- The worker's forecast window schedule on the deployed API (default assumed). Phase 3 reads it.
- Who holds the 4000 staked tokens, and whether more stake will enter before the dispute (the quorum holds up to 8000 tokens of other stake, section 5).
- The read rate of eleven agents per tick on the real API and on the public RPC endpoint; both are bounded by the counts after phase 3 and not measured here.
- The final outcome of q1 and q2 on the real feeds; they depend on what GitHub shows between 22:30 and 11:30.
