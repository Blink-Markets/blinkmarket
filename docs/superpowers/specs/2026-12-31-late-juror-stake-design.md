# Late juror stake and the cost of a failed vote — design

Date: 2026-12-31. Status: decided by the user in rounds of questions on 2026-12-31 (issue #91); not built. The decisions are recorded as O-59 to O-63 of the [next-generation design](2026-11-23-next-generation-design.md). They apply to the next testnet generation; `p2-alpha-1` keeps its rules.

## 1. The problem

`commitVote` refuses the creator, the proposer, the challenger, an appellant and an address with a position. It compares addresses, so a person who is refused at one address can vote from another (O-26). Three things follow, and they need different answers:

1. **The contracts cannot tell that two addresses are one person.** Not solved here (§3).
2. **Stake can arrive after its owner knows that they are losing.** The snapshot of a round is one second before the round starts, and an appeal takes a new one. Solved for results by §4.
3. **A failed attempt is cheap.** The losing side loses 5% of its stake, and the winning side loses nothing. Made more expensive by §5.

**Worked example.** The jurors hold 4,000 shares, so open payouts may reach 200. A trader holds 200 YES, over several addresses, that cost 100. The right answer is NO. Honest jurors with 400 shares vote.

- From a second address the trader proposes YES, with a bond of 10. After the close, a third address stakes 500. The proposal is challenged.
- The total is 4,500, so the quorum is 900, which is exactly reached. YES wins with 500 against 400.
- The trader receives 200 instead of 0. The 500 are not slashed, and they earn the 20 slashed from the honest jurors. The proposal also wins 8: the challenger's bond less the jurors' cut.
- If the vote is lost instead, the trader loses 25 of stake, the bond of 10 and 0.5 of the proposer's role stake: 35.5 against a gain of 228. The attempt breaks even at a chance of success of 13.5%.

## 2. What the user decided

| Question | Decision | Record |
| --- | --- | --- |
| Which attacker comes first | A party to the market that acts once it sees it is losing. Long-prepared parties and cartels are not the target. | O-59 |
| Is a truthful vote from a second address a problem | No. Only a wrong result is. | O-59 |
| Proofs of identity | None: "確實也不該在這個去中心化市場做身分驗證" ("indeed, a decentralised market should not verify identities"). | O-59 |
| What is good enough for mainnet | An attempt has a negative expected value, at a stated chance of success. | O-59 |
| Which honest turnout to assume | None. The analysis covers a range (§6). | O-59 |
| When stake must exist | Before the market closes. | O-60 |
| Which rounds | Every round of a result dispute: level 0, appeals and restarts. | O-60 |
| Base of the quorum | The smaller of the total before the close and the total at the snapshot. | O-60 |
| Creation disputes | Unchanged: the stake one second before the round. | O-60 |
| Slash for the losing side | 20%, and 20% for a vote not revealed. | O-61 |
| Who gets the slash | 5% of the weight goes to the winning side, the other 15% to the treasury, for a losing vote and for one not revealed. The user first chose the winning side for all of it, and changed that when a test showed what a winning attacker would earn (§5). | O-61 |
| When the credit gate of an appeal lifts | Decided on the smaller credited total, as in §4, although it can make an honest appeal need more votes. | O-60 |
| Cap on repeated slashes in one dispute | None. | O-61 |
| Bonds | Unchanged: 5% of the maximum payout, doubled at each appeal. | O-61 |
| An attacker with more stake than every honest vote | Accepted and stated (§6). Raising turnout is [issue #304](https://github.com/Blink-Markets/blinkmarket/issues/304). | O-62 |
| Stalling a market into INVALID | [Issue #303](https://github.com/Blink-Markets/blinkmarket/issues/303), required before mainnet (§7). | O-62 |
| Which generation | The next testnet generation, after the open early-exit pull requests. | O-63 |

## 3. Options of issue #91 that are not built

- **Identity or uniqueness proofs.** To compare people, every trader would need a proof, not only every juror. It adds an outside dependency and costs privacy, and only a wrong result is a problem here.
- **Random selection of jurors, weighted by stake.** With voluntary voting it keeps the expected ratio between the attacker's votes and the honest ones: both are sampled at the same rate. It adds variance, so a minority sometimes wins. It helps only with a duty to vote, which is the subject of issue #304, and it needs a source of randomness.
- **Penalties for correlated votes.** Honest jurors agree because they see the same facts, so a unanimous honest round and a cartel look the same.
- **Stake age as a fixed number of days, or from the opening of the market.** A juror who joins during a market of up to 90 days could not vote on it. The close is late enough for new jurors and still before most results are known.

## 4. Stake counts only if it existed before the close (O-60)

For a dispute of kind `RESULT`, with `cutoff = closeAt − 1`:

- **Weight.** `min(stakeAt(juror, snapshotAt), stakeAt(juror, cutoff), slashableStake(juror))`. A juror with none before the close gets `NoWeight`.
- **Totals.** `total = min(totalStakeAt(snapshotAt), totalStakeAt(cutoff))` and `eligible = min(eligibleStakeAt(level, snapshotAt), eligibleStakeAt(level, cutoff))`. They replace the totals at the snapshot in `_quorum`, its level-0 floor, and the check in `_startRound` that lifts the credit gate (O-25, R-1).
- **Credit.** Admission to a credited round does not change: `eligibleAt` at the snapshot and `creditOf` now. The rule on stake comes on top.

For a dispute of kind `CREATION` nothing changes. The rule must test the kind, not whether `closeAt` has passed: a creation dispute can still be running when `closeAt` passes.

**Why the total changes too.** If late stake raised the quorum but could not vote, a losing trader could stake after the close, not vote, and push the quorum out of reach until the market times out to INVALID, which refunds costs. That works on today's contracts (§8, D). The smaller of the two totals also lowers the quorum when stake leaves after the close.

**What late stake can still do.** It cannot raise the quorum above what the total at the close sets, but it can fill a gap that departing stake left. With a payout of 100, 4,000 staked at the close and 2,000 unstaked after it, 400 honest votes reach the quorum of 400 and decide. If a losing trader then stakes 500 and does not vote, the quorum is 500 and the market ends INVALID. The credited total has the same gap. Today's contracts behave the same way. Subtracting the stake that arrived after the close would be worse: staking and unstaking in turn would lower the quorum at will. Known limit, part of [issue #303](https://github.com/Blink-Markets/blinkmarket/issues/303).

**Cases**

| Case | Result |
| --- | --- |
| A juror staked before the close and adds more after it | Only the earlier part votes, and only that weight can be slashed for the vote |
| Stake in the second of `closeAt` | Does not count |
| A juror unstakes after the close | Its weight falls with its stake at the snapshot, as today |
| Many jurors leave after the close and new ones replace them | The new ones cannot vote, so the quorum may not be reached and the market ends INVALID. Accepted: this is better than a result decided by a few |
| A trader loses level 0, stakes and appeals | The new stake has no weight. Honest jurors cannot add stake for the appeal either |
| Jurors earn credit after the close and an appeal follows | Their stake is not in the credited total at the close, so the quorum of a gated round can be lower than today, never below the level-0 floor. If the credited total is below that floor, the credit gate lifts (R-1): every juror with stake from before the close may vote, but the quorum becomes `quorumBps[level]` of all the stake, 30% at level 1. See below |
| A position is sold before the close (O-50) | An account with nothing left in the market has no conflict, as O-54 says |
| Someone buys an address that staked in time | Cannot be seen on chain. Known limit |
| A trader sees the result before the close and stakes in time | Not stopped. Known limit |

**A lifted gate can block an honest appeal.** With 2,000 staked and a juror of 490 that earned its credit after the close, the gate stays on today, the quorum is 400 and that juror decides the appeal alone. With O-60 the gate lifts, the quorum is 600 and the round restarts; if nobody else votes, the level-0 result stands. Found in review and accepted by the user on 2026-12-31. It needs jurors that reach the credit threshold between the close and the appeal, which is most likely early in a generation, since no credit is imported (O-37). Two other rules would avoid it, and both let a credited attacker block an appeal on purpose in more cases than O-60, which allows it only when credited stake has left since the close (the gap above):

- *Decide the lift on the credited total at the snapshot, and keep the smaller total for the quorum.* When the credited stake that can vote is below the floor, credited stake added after the close keeps the gate on, and the appeal cannot reach its quorum.
- *Read the credited total only at the snapshot.* Credited stake added after the close can then block an appeal in any state.

## 5. A lost vote costs 20%, of which the winning side gets a quarter (O-61)

- `incoherentSlashBps` goes from 500 to 2,000 and `nonRevealSlashBps` from 1,000 to 2,000, in the presets of the next generation.
- The two move together. If not revealing cost less than revealing a losing vote, a juror that sees it is losing would withhold its vote. `BlinkRegistry._validate` therefore reverts `InvalidParams` when `nonRevealSlashBps < incoherentSlashBps`.
- A quarter of every slash that goes to a pool today still does; the rest goes to the treasury. A new field `slashPoolBps`, 2,500 in the presets and the last field of `Params`, sets the share. `BlinkRegistry._validate` refuses a value above 10,000, which would make every settlement of a losing vote revert. The rounding remainder goes to the treasury. A slash that goes to the treasury in full today, after a timeout, does not change. The amounts in `VoteSettled` and `Slashed` stay the whole slash.
- Each level is slashed on its own, so a juror that votes for the losing side at all three levels loses up to 60% of its weight. A vote withheld in a round that restarts costs 20% each time, so the total can be higher.

In the example, a lost attempt costs 100 + 10 + 0.5 = 110.5 and a won one gains 200 + 8 + 20 = 228, as today. It breaks even at 32.6% instead of 13.5%.

**Why the winning side does not get all of it.** An attacker with more stake than the honest jurors would then take 20% of theirs. `test_bribeAbove50PercentIsBoundedByPayout` checks that a coalition with 51% of the stake gains no more than the maximum payout. It fails when the whole 20% goes to the winning side, and passes with this split.

**Costs, accepted**

- A juror with an honest but wrong view loses four times as much. An agent that commits and then goes offline loses twice as much, and the winning side gets 5% of that weight instead of 10%.
- **Voting pays only a confident juror.** Today the slash moves between the two sides, so a vote has a positive expected value when the chance to be on the winning side is above that side's share of the revealed weight. With the split, the loss is four times the source of the reward. When 30% of the revealed weight ends on the losing side, a juror needs a chance of about 90% to be on the winning side, instead of 70%. The fee share does not depend on voting. Lower turnout makes an attack cheaper (§6), so the testnet has to measure this, and [issue #304](https://github.com/Blink-Markets/blinkmarket/issues/304) covers turnout.
- The treasury earns from disputes. On the testnet the treasury and the main jurors are the same people (O-38), which the docs must say.
- A larger slash lowers the total stake more, and with it the room for new markets until jurors add stake.

## 6. What remains, by honest turnout (O-62)

The table takes the example: 4,000 shares of other stake, a gain of 208 from a flip and the challenger's bond, the attacker's part of the slash, and 10.5 of bond and role stake at risk. *Honest turnout* is the share of the 4,000 that votes for the right answer. The attacker's stake is the least that reaches the level-0 quorum and matches the honest votes; any more wins. The last two columns are the chance of success at which an attempt breaks even.

| Honest turnout | Attacker's stake | As a multiple of the payout | Breaks even today | Breaks even with O-61 |
| --- | --- | --- | --- | --- |
| 5% | 750 | 3.8 | 18.0% | 42.4% |
| 11.1% | 444 | 2.2 | 12.4% | 30.2% |
| 15% | 600 | 3.0 | 14.5% | 35.4% |
| 20% | 800 | 4.0 | 16.9% | 40.7% |
| 30% | 1,200 | 6.0 | 20.8% | 48.3% |
| 40% | 1,600 | 8.0 | 23.9% | 53.4% |
| 50% | 2,000 | 10.0 | 26.4% | 57.1% |
| 60% | 2,400 | 12.0 | 28.5% | 59.9% |

- **An attacker that holds more than all honest votes, staked before the close, wins and is not slashed.** No slash changes that. The security multiple of 2 is what limits it: the attacker must hold more than 2 times the payout, before any slash lowers the total stake. The table's least is 2.2, because there the attacker's stake comes on top of the 4,000 that set the payout.
- Holding that stake costs little. It earns the vault's interest and the jurors' fee share.
- An honest appeal can still overturn a wrong level-0 result. The table prices one round only.

## 7. What this does not close: INVALID (O-62)

A losing trader may prefer INVALID, which refunds the cost. The slash does not reach a round that nobody wins, because revealed votes are not judged there.

- **Low turnout.** When less than 20% of the stake that counts votes, no round decides and the market times out to INVALID. In the example, honest jurors with 400 of 4,000 were enough for the attack to win. With O-60 the attack fails, but the result is INVALID, and the trader gets back 100 instead of 200, with no stake and no bond lost.
- **A split vote or withheld reveals,** by an attacker staked before the close: T-46 and T-51, accepted on the testnet by O-49, which already requires a price before mainnet.
- **Late stake that fills the gap of departed stake** (§4).

So O-60 and O-61 meet the goal of §2 for flipping a result, not for forcing INVALID. Issue #303 must close that before mainnet.

## 8. Evidence

Run on 2026-12-31 on a copy of the contracts at `de5d7b4`, with the example's amounts, `securityMultipleBps` 20,000 and level-0 quorum 20%; then again with a throwaway prototype of §4 and the slashes of §5. Neither the scenarios nor the prototype is part of this repository; the build writes its own tests (§9).

| Scenario | Today | Prototype |
| --- | --- | --- |
| A. 500 staked after the close, against 400 honest | Admitted. YES wins, the position pays 200, the 500 stay whole and earn 20 | `commitVote` refuses it; the round restarts, because 400 is below the quorum of 800. At the hard deadline the market ends INVALID, the trader gets 100 and the bond of 10 comes back |
| B. 500 staked in time, against 600 honest | NO wins, 25 slashed | NO wins, 100 slashed |
| C. Level 0 lost, then 1,200 staked and an appeal | Admitted. YES wins the appeal | `commitVote` refuses it; the appeal round does not decide, and at the hard deadline the level-0 result NO stands |
| D. 500 staked after the close that never vote, 800 honest | Every round restarts, INVALID, the trader gets 100 | NO in the first round, the trader gets 0 |
| E. A juror with 400 adds 300 after the close | Votes with 700 | Votes with 400 |
| E. Stake in the second of `closeAt` | Admitted | Refused |
| F. Creation dispute, stake a second before it | Admitted | Admitted |
| G. 500 staked in time, against 400 honest | YES wins; 20 slashed from the honest jurors, 20 to the attacker | YES wins; 80 slashed, 20 to the attacker and 60 to the treasury |

- **Interface.** The ABI of `BlinkResolution` does not change. `BlinkJurors.slash` returns the whole slash and the part kept for the pool. The prototype fixed that part at a quarter; as a field of `Params` it also changes the ABI of `BlinkRegistry` and the manifest.
- **Gas.** `commitVote` on a result goes from 145,549 to 148,359, and `settleRound` from 79,005 to 86,859.
- **Size.** The runtime of `BlinkResolution` goes from 23,936 to 23,976 bytes, and that of `BlinkJurors` from 11,385 to 11,598. The limit is 24,576 (EIP-170).
- **Two more cases,** found in review and run on both: the refill and the lifted gate of §4.
- **The existing contract tests,** unchanged, with the prototype: 32 fail and the rest pass, the invariant suite included. Seven of them fail with the stake rule alone: they earn credit after the close, so the gate they expect lifts (§4). The other 25 fail only with the new slash amounts.

## 9. Building it (O-63)

It starts after the open early-exit pull requests are merged, since one of them edits `commitVote`, and it is finished before the contract interfaces freeze. Issue #91 stays open until then.

1. **Contracts.** §4 in `BlinkResolution` and the check of §5 in `BlinkRegistry`. The juror conflict rule of the bounties (`hasStake`) also goes into `BlinkResolution` later. The prototype leaves 600 bytes in `BlinkResolution`, an estimate: it has neither `slashPoolBps` nor the early-exit changes.
2. **Tests, failing first.** Scenarios A to G of §8 and the two cases of §4 that stay (the refill and the lifted gate); the boundary at `closeAt − 1`, `closeAt` and `closeAt + 1`; a restarted round and a credited round; a creation dispute that is still open when `closeAt` passes; the credit gate lifted on the new totals.
3. **Off-chain copies.** The indexer's and the client's ABIs, the manifest schema (`slashPoolBps` is optional there, since `p2-alpha-1` has none, and the deployer requires it), the comment on slashes in `packages/schemas/src/protocol.ts`, the mechanism model (`packages/mechanism-model/src/resolution.ts`) and its differential test, the presets in `packages/schemas/src/protocol-params.ts`, `docs/P1_PROTOCOL_CONTRACTS.md` and the juror guide on the website when it switches to the new generation. The reference juror already skips a round that answers `NoWeight`.
   The `Slashed` event names one receiver. When a slash is split it keeps naming the jurors contract, and the interface comment says that the treasury gets the rest.
4. **Simulation.** The Q13 rerun that O-39 requires before the deployment uses the new slashes. `scripts/q13/criteria.json` registers the withheld-vote slash of T-46 at 0.1, so that criterion is registered again before the run.
5. **On the testnet, watch** how much stake votes in each round, how many commitments are never revealed and how much honest jurors lose. The slash can only change with a new generation.
