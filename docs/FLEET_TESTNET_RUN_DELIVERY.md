# Fleet testnet run on p2-alpha-1: Delivery record

This is the record that section 10 of the [run plan](superpowers/plans/2026-12-10-fleet-testnet-run.md) asks for. The run took place on 2026-12-13 and 2026-12-14. All times are UTC. Amounts are in ETH or bUSD. No wallet address is written here.

**Status.** The market lifecycle part of the run is done: two class B markets were created, opened, traded, proposed, one was disputed, both reached FINAL and both traders redeemed. The forecaster part was **not exercised** (section 2). The run therefore did not give gate G1 or the live pages (#52, #53) any forecaster data. This record does not call the whole run complete.

**Terms** are those of the plan (fleet, world file, generation, class B, T0, tick, quorum). One more: a **fill** is a trade that landed on chain after a maker's quote.

---

## 1. What ran

| Item | Value |
| --- | --- |
| Generation | `p2-alpha-1`, Base Sepolia (chain 84532) |
| Blink commit | `ef72ddf` (the runtime: bounded event reads of PR #73, plus #59) |
| Fleet repository commit | `206ed48` |
| API | `https://api.blinkmarket.xyz` |
| RPC | The public Base Sepolia endpoint (`https://sepolia.base.org`). The keyed fallback was not used. `BLINK_LOG_BLOCK_RANGE` was set as in prerequisite 2 of the plan. |
| Agents | 11 (the roster of plan section 4.1). Phase 2 ran 2 of them, phase 3 ran 10, phase 4 ran 8. |
| Read limit | `600,20`. The operator raised it before 2026-12-13 22:00 and confirmed it on #33 on 2026-12-13 at 19:03 UTC. Phase 2 (17:29 to 17:55) ran before that confirmation; this record does not say which limit was in force then. A restore was requested on #33 at the end of the run; the restore is not confirmed in this record. |

## 2. What was not exercised

The forecaster had nothing to answer. In the whole run:

- Forecast submissions: **0**. There is no `forecast_submitted` or `forecast_decision` event in any agent log.
- Windows with a root: **0**. Each market had one forecast window (PRE_CLOSE, about 10:00 to 10:30 on 12-14: m8 10:00:16 to 10:30:16, m9 10:00:24 to 10:30:24). Both closed with `root` null.
- Snapshots uploaded: **0**. Anchors of roots: **0**. Sources reported CHANGED: **0**. No `snapshot_skipped` was logged, so no source check is on record.
- Consensus lines: none. The freshness route answered for both markets at 15:31 on 12-14 with `level` NONE, `lastAnsweredWindow` null, `windowsBehind` 1 and one window with 0 answers.

Why. Two late starts, each caused by the machine running the fleet being suspended (section 8):

1. Phase 3 started 2 h 22 min late, so both markets opened at 00:55 on 12-14 instead of 22:30 on 12-13. The API plans windows for open markets only, and never backfills. DAILY windows fall only at UTC midnights that lie in the future and before `closeAt`. The next midnight (12-15 00:00) is after `closeAt` (11:30 on 12-14), so no DAILY window was planned. Only the PRE_CLOSE window was planned.
2. Phase 4 started 1 h late (10:45:07 instead of 09:45), after both PRE_CLOSE windows had closed (10:30:16 and 10:30:24). In phase 3, forecaster-1 ran from 00:53 to 01:14, while no window was open.

What this means for the plan's goals is in section 11.

## 3. Phases

| Phase | Planned | Actual | Result |
| --- | --- | --- | --- |
| 1. Fund | 12-12 | 12-12 (time not recorded here): 11 sends of 0.003 ETH from the funder | Done. |
| 2. Create | 12-13 17:30 | 17:29:31 to 17:55:18 | Exit 0. Invariants ok (9 markets known, index lag 0). `problems` empty. |
| 3. Trade | 12-13 22:15 to 00:15 | Started by hand at 00:52:33 on 12-14, stopped with SIGINT at 01:14:28 | Invariants ok (2 positions each for trader-1 and trader-2). `problems` empty. The exit code is not recorded. |
| 4. Settle | 12-14 09:45 to 15:45 | Started at 10:45:07, stopped with SIGINT at 15:31:25 after both markets were FINAL and redeemed | Exit 0. Invariants ok. Report: "no problems detected". |

Other facts of the phases:

- **Phase 2.** juror-1 staked 1000 at 17:29:48. Market 8 was created at 17:30:19 and market 9 at 17:30:27, well inside the 18:30 bound of plan section 3.4. `totalStaked` was 5000 afterwards.
- **Phase 3.** `fund.minEth` was lowered from 0.003 to 0.002 before this phase: juror-1 held 0.0029972 ETH after phase 2, which is below the preflight minimum (`AGENTS_UNFUNDED`). No transaction was needed. keeper-1 opened market 8 at 00:55:16 and market 9 at 00:55:18 (`open` allows a late open). juror-2 staked, so `totalStaked` became 6000. keeper-1 also sent 4 `distributeFees` on the old FINAL markets 1 to 4 (00:55:20 to 00:55:26).
- **Phase 4.** The chain scans started about 167 thousand blocks behind (`chain_scan_behind`) and caught up between 10:57 and 11:15, before the proposals at 11:30 (section 7). The supervisor was stopped only after both markets were FINAL and both traders had redeemed.
- **Outcome check** (plan phase 4), at 11:13 and 11:24, that is about 17 and 6 minutes before `closeAt` (the plan said 15 and 5). The Node feed listed 6 commits after `openAt`, so q1 is YES. The Next.js feed listed `v16.6.0-canary.18` at 2026-12-13T23:18:40Z, so q2 is YES. The world was left unchanged: the proposer and both jurors say YES on both questions, and the challenger says YES on q1 and NO on q2. No restart was needed. `totalStaked` read 6000 at 11:13.

## 4. Markets and the timeline

| | Market 8 (q1, Node.js: at least 3 commits) | Market 9 (q2, Next.js: a new canary release) |
| --- | --- | --- |
| `openAt` | 1797201020 (12-13 22:30:20) | 1797201027 (12-13 22:30:27) |
| `closeAt` | 1797247816 (12-14 11:30:16) | 1797247824 (12-14 11:30:24) |
| `hardDeadline` | 1797294796 (12-15 00:33:16) | 1797294804 (12-15 00:33:24) |
| Path | Proposed YES, not challenged | Proposed YES, challenged (RESULT), jurors voted YES |
| Final | FINAL, outcome YES | FINAL, outcome YES |
| Pairs minted | 20 of `maxPairs` 30 | 20 of `maxPairs` 30 |

Actual times against the expected times of plan section 3.6:

| Step | Expected | Actual | Difference |
| --- | --- | --- | --- |
| `createMarket` (q1, q2) | 17:30 | 17:30:19, 17:30:27 | seconds |
| `open` by keeper-1 | 22:30 | m8 00:55:16, m9 00:55:18 (12-14) | +2 h 25 min |
| DAILY window 23:30 to 00:00 | opens 23:30, deadline 00:00 | not planned (late open, section 2) | not held |
| PRE_CLOSE window | 10:00 to 10:30 | m8 10:00:16 to 10:30:16, m9 10:00:24 to 10:30:24; both closed with root null | on time, unanswered |
| `closeAt` | 11:30 | m8 11:30:16, m9 11:30:24 | seconds |
| `proposed` | 11:30, before 11:32 | m8 11:30:26, m9 11:30:43 | +10 s, +19 s after `closeAt` |
| `challenged` (m9) | 11:30:20 | 11:31:04 | +44 s |
| jurors commit (m9) | right after the challenge | juror-2 11:31:23, juror-1 11:31:29 | as expected |
| reveal (m9) | 12:30 | juror-1 12:31:15, juror-2 12:31:16 | +1 min |
| `settle_round` (m9) | 13:30 | 13:31:22 | +1 min 22 s |
| `finalize_dispute` (m9) | 14:30 | 14:31:52 | +1 min 52 s |
| `settled_vote` (m9, both jurors) | after the dispute | 14:37:12, 14:37:13 | as expected |
| `finalize_unchallenged` (m8) | 15:30 | 15:30:36 | +36 s |
| `hardDeadline` | 12-15 00:33 | not reached; both markets were FINAL by 15:31 | about 9 h of margin |

The windows of the dispute follow from the snapshot at 11:31:03 (`commitEnd` 12:31:04, `revealEnd` 13:31:04, `appealEnd` 14:31:04, one hour per step). The small delays are the keeper's and the agents' 10 s ticks.

## 5. Counts

### Transactions by agent

The nonce of each wallet after the run gives **98 transactions** in all. The agent logs name only some of them by kind, so the table shows both numbers.

| Agent | Nonce (transactions sent) | Actions named in the logs |
| --- | --- | --- |
| creator-1 | 9 | `market_created` 2 |
| juror-1 | 9 | `juror_staked` 1, `committed` 1, `revealed` 1, `settled_vote` 1 |
| juror-2 | 7 | `juror_staked` 1, `committed` 1, `revealed` 1, `settled_vote` 1 |
| maker-1 | 8 | `deposited` 1, `maker_epoch_raised` 1 |
| maker-2 | 8 | `deposited` 1, `maker_epoch_raised` 1 |
| trader-1 | 11 | `filled` 2, `redeemed` 2 |
| trader-2 | 11 | `filled` 2, `redeemed` 2 |
| forecaster-1 | 5 | none |
| keeper-1 | 14 | `open` 2, `distribute_fees` 6 (markets 1 to 4, then 9 and 8), `settle_round` 1, `finalize_dispute` 1, `finalize_unchallenged` 1 |
| proposer-1 | 9 | `proposed` 2 |
| challenger-1 | 7 | `challenged` 1 |
| **Total** | **98** | **36** |

The 62 other transactions have no event of their own in the logs, so this record does not split them by kind. forecaster-1 has a nonce of 5 and no logged action. The fleet report's own transaction count (0, 6 and 4 in phases 2, 3 and 4) counts only events that carry a transaction hash (deposits, fills and redemptions).

### Quotes, fills, windows

| What | Count |
| --- | --- |
| Quotes posted | 8 (each maker quoted each of the 4 requests; off chain) |
| Requests for quote (RFQ) posted | 4 (each trader, one per market) |
| Fills | 4, all of 10 pairs, with 4 distinct digests and 4 distinct transaction hashes |
| Fill prices | m8: both at 7650 bps (the cheaper of the quotes 7800 and 7650). m9: both at 5650 bps (quotes 5800 and 5650). |
| Forecast submissions per window | 0 |
| Windows closed | 2 (the PRE_CLOSE window of each market), both with root null |
| DAILY windows | 0 |
| Anchors of roots | 0 |
| Snapshots uploaded | 0 (none expected; plan section 4.4. The forecaster checked no source, so none was even tried) |

## 6. What changed, quorum and redemptions

**What changed.** Nothing was reported CHANGED on either market, because the forecaster made no check. The live pages could not show a changed source. This record does not include a read of the pages themselves.

**Quorum.** The dispute on market 9 is dispute 2, round 0.

| Item | Value |
| --- | --- |
| `totalStaked()` at the snapshot | 6000 |
| Quorum | 1200 |
| juror-1 committed weight | 1000 (and revealed 1000) |
| juror-2 committed weight | 1000 (and revealed 1000) |
| Round | 2 committers, 2 revealers, revealed weight [2000, 0], leading choice 0 (YES) |
| Result | `settled` true, `restarted` false: **the round settled** at level 0, no appeal. Final choice 0; the challenger's challenge did not succeed. |

This is the arithmetic of plan section 5: with two jurors, a single juror (1000) is below the quorum (1200), so both were needed, and both took part.

**Redemptions.** Each trader redeemed 10 bUSD (`payoutMicros` 10000000) on each market, final outcome YES.

| Trader | Fills (10 pairs each) | Payout |
| --- | --- | --- |
| trader-1 | m8 at 7650 bps, m9 at 5650 bps | 10 bUSD on m8, 10 bUSD on m9 |
| trader-2 | m8 at 7650 bps, m9 at 5650 bps | 10 bUSD on m8, 10 bUSD on m9 |

The payout is 10 pairs at 1 bUSD each. At those prices a fill costs about 7.65 bUSD on m8 and 5.65 bUSD on m9, plus the 1 percent fee of plan section 4.2. Wallet balances were not read, so the net result per trader is not recorded.

## 7. Rates and errors

| Phase | `tick_error` | `backoff` | `fatal` | Restarts | `chain_scan_behind` / `caught_up` | `scan_failed` | `log_range_refused` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2 | 0 | 0 | 0 | 0 | 0 / 0 | 0 | 0 |
| 3 | 1 (maker-1, HTTP, during the 01:00 UTC hour) | 0 | 0 | 0 | 2 / 2 (juror-1) | 0 | 0 |
| 4 | 26 | 0 | 0 | 0 | 7 / 7 (juror-1 3, juror-2 3, proposer-1 1) | 2 | 0 |

All `tick_error` events were transient, and none repeated after the minute listed:

| When (12-14) | Agents | Code | Cause |
| --- | --- | --- | --- |
| 10:46:40 to 10:46:50 | all 8 agents of phase 4, one each | TypeError (6), HTTP (2) | A network blip right after the start. The same blip made one `scan_failed` (`UND_ERR_SOCKET`) each for juror-1 and proposer-1 at 10:46:40. |
| 12:47:29 to 12:48:10 | 8 agents, 1 to 2 each (15 in all) | SyntaxError | The public API returned Cloudflare 521 and 522 (an HTML body) for about a minute. It was back at 12:48:21. |
| 14:08:35 | juror-2, once | ContractFunctionExecutionError | No detail was logged. Probably a transient RPC read. |
| 14:54:58 | proposer-1 and challenger-1, once each | INTERNAL_ERROR | One API 500. |

The `chain_scan_behind` lines were the expected catch-up after a pause: the scans caught up at 10:57:23 (`proposer.appeals`), 10:59:12 and 10:59:38 (`juror.commits`), and 11:14:39 and 11:15:08 (`juror.reveals`). Of the 7 caught-up lines in phase 4, 5 are this post-start catch-up; the other 2 are `juror.votes:2` at 14:37:10 and 14:37:12. No read range was refused (`log_range_refused` 0). Two reads did fail: the `scan_failed` events (`UND_ERR_SOCKET`) at 10:46:40 above, and the 14:08:35 juror-2 error, which was probably an RPC read.

The per-agent `tick_error` counts are: phase 3, maker-1 1; phase 4, challenger-1 4, proposer-1 4 and each of the other six agents 3. They are in the summary files, but the report printed "no problems detected" with 26 tick errors in phase 4 (see follow-up 3).

## 8. Deviations and what limited verification

Stated as facts.

1. The machine running the fleet was suspended for several hours (about 19:00 on 12-13 to 00:00 on 12-14). The timed start of phase 3 (22:30) did not fire. Phase 3 was started by hand at 00:52:33, 2 h 22 min late. The markets opened 2 h 25 min after `openAt`.
2. Phase 3 was stopped with SIGINT at 01:14:28, so that two supervisors would not run together after the pause. The trades had finished by 00:56:34.
3. The machine was suspended again before phase 4. The timed start (09:45) did not fire and the supervisor was started by hand at 10:45:07, 1 h late. The PRE_CLOSE window (10:00 to 10:30) had closed.
4. No DAILY window existed (section 2). No forecast was made, no source was checked, nothing was snapshotted or anchored.
5. `fund.minEth` went from 0.003 to 0.002 (preflight only).
6. Two short API outages (521 and 522 for about a minute; one 500). They had no effect on the run.
7. The outcome check ran at about 17 and 6 minutes before `closeAt`, not at 15 and 5.
8. The proposal and dispute steps have no transaction hash in the agent logs (section 10).
9. Not verified here: the live pages and the G1 checks (no forecaster data to show), the restore of the read limit, and the net trader results (no balance reads).

## 9. Cost

- **Funder:** 0.2 ETH before, 0.166998614 ETH after. That is 0.033 ETH sent (11 wallets of 0.003 ETH) and about 0.0000014 ETH of gas.
- **Agents:** the 11 wallets started with 0.033 ETH in all and ended with 0.0329299 ETH in all. The gas of the 98 transactions was about 0.00007 ETH.

## 10. Transaction hashes for the explorer links

These are public testnet hashes.

| What | Hash |
| --- | --- |
| Fill, trader-2, market 9 | `0xbdcb87033522267fff3e8ec6fa7152d0e91c77f05c4034bed72718d0ac5478bc` |
| Fill, trader-1, market 8 | `0x15c3d17a09395eba689f7dae5c329c71045bd7baba0de7a35559e6169f349e0e` |
| Fill, trader-2, market 8 | `0x608ecc4cb2989c112c5ea4be373d9ded1ccdb377eaf1fbd250748473df2749a0` |
| Fill, trader-1, market 9 | `0x3b7221a7dc8da3e23532c72c07481a5b015c7e3ba3d19c45e8853a5a6e99938a` |
| Redemption, trader-1, market 9 | `0x551246dfe28fdec05ac194584ea23dd3a971d65baf5bd7843be1876b939fc2ae` |
| Redemption, trader-2, market 9 | `0x16ee0e2713c1f87b742db7960fb522f0ebaebab47ad2851c58d85346ab3b5073` |
| Redemption, trader-2, market 8 | `0x849baf9a2af01f362c1428deb1e5618f86802b6a8a2b28774621242a192d3037` |
| Redemption, trader-1, market 8 | `0xa01ea416d22f12585011040cbe503d588bb1c164eacf1b8248df93de777d48ec` |
| Deposit, maker-1 (100 bUSD) | `0x7a1e6553c37aa2d4d2f92f7c0b03384f0fd3a277bc408bed70edb8a006ecbd9b` |
| Deposit, maker-2 (100 bUSD) | `0x97a7fd3b76eeac256f7ea9a8dc698937815c78026de90fef32f7ad19ada82ad5` |

**Proposal and dispute steps.** The agents do not log a transaction hash for `proposed`, `challenged`, `committed`, `revealed`, `settle_round`, `finalize_dispute` or `finalize_unchallenged`. This record therefore gives none; it does not infer them. The explorer link for those steps has to be found from the contract events. What the logs do carry are content hashes, which are not transaction hashes:

| What | Evidence hash |
| --- | --- |
| Proposal on market 8 | `0x86cf636ef8a4277892f97e4ec9a2786e38f4c50201a545e52a0671c8e7460f2f` |
| Proposal on market 9 | `0xe9a4e9a6d4c8c744afc6814332f6c69ec3cd1332e744100ba0106967c1870163` |
| Challenge on market 9 (dispute 2) | `0xe63027480d80f1bd64e2d03ff5888ec5774f4c11ac6cbc643213a10ca67a775d` |

## 11. What this means for gate G1 and the live pages

- **Gate G1 and the live pages (#52, #53) still lack forecaster data from a live run.** The run gave them two real markets with the full lifecycle: `OPEN`, `PROPOSED`, `DISPUTED` and `FINAL` states, quotes and fills, a settled dispute and redemptions. It gave no answered window, no consensus, no freshness level above NONE and no changed source.
- The freshness routes work on a market with no answers (they returned `level` NONE and `windowsBehind` 1 on both markets). This is a read of the empty case only.
- A run that does exercise the forecaster needs a market that opens before a UTC midnight and a supervisor that is running at each window. This record does not plan that run.

## 12. Follow-ups: to open

None of these is opened yet. 1 to 5 are the list of plan section 11, with what this run showed. 6 and 7 come from this run.

1. **Blink: the trader keeps retrying a full market** (`fill_missed` with `FILL_REJECTED_BEFORE_SEND`, then `RFQ_LIMIT_REACHED`). Not met in this run: each market minted 20 of 30 pairs and there was no `fill_missed`. Test first, as the plan says: a market with `maxPairs` 10 and two traders.
2. **Fleet repository: `scenarios/soak.json` and the world generator give proposer and challenger no `outcome`.** Not met in this run, which used a hand-written world with outcomes. As in the plan: emit `outcome` beliefs for the proposer, challenger and juror, `sources` with files for the forecaster, and `maxPairs` of at least twice the trader quantity. Fixed in the fleet repository (ivcained/blink-agent-fleet#4, merged 2026-12-15).
3. **Fleet repository: the report does not flag `tick_error` or `backoff`.** Seen again: 26 `tick_error` events in phase 4, and the report still printed "no problems detected". The per-agent counts are in the summary, but no threshold fails the invariants. Align the event names in `src/report.mjs` with the runtime as the plan says. Fixed in the fleet repository (ivcained/blink-agent-fleet#4, merged 2026-12-15).
4. **Comment on #28 (not a new issue).** The quorum arithmetic held: with two jurors the level 0 quorum (1200 of 6000) needed both (1000 each), and the round settled with both committed. Items 2, 7 and 8 matter for any run with few jurors.
5. **Blink: archive a changed feed served as `application/atom+xml`.** Not tested by this run: no source was checked, so no `snapshot_skipped` was seen. Fixed in the agent since: a changed feed served as `application/atom+xml`, `application/rss+xml`, `application/xml` or `text/xml` is uploaded as `text/plain` with its exact bytes (see the P3 agents progress record).
6. **Run procedure (an operations lesson, not a Blink bug): a timed phase start must wait on wall-clock time.** A relative sleep does not count the time while the machine is suspended, so a start planned for 22:30 never fired after a pause, and neither did the start of phase 4. Use a loop that compares the current time with the target time, or start by hand and say so. Put this in the run procedure, and check the clock before each timed start. Fixed in the fleet repository (ivcained/blink-agent-fleet#4, merged 2026-12-15).
7. **Blink: a market that opens late can get no DAILY window.** Window planning covers open markets only and never backfills. DAILY windows fall only at future UTC midnights before `closeAt`, so a late open can leave a market with only a PRE_CLOSE window. Here both markets opened at 00:55 on 12-14 and had only PRE_CLOSE. This follows plan section 3.2. Decide whether it is the wanted behavior for a late open, and if it is, say it where the windows are documented. Decided 2026-12-15: kept as is; documented in `apps/web/content/docs/forecaster.md`, `docs/design/05-research-operations.md` and `docs/M3_FORECASTS.md`.
