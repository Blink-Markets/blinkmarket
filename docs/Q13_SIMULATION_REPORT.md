# Q13 attack simulation: the scripted run

*Report date: 2026-12-08. A Traditional Chinese companion with the same content is [Q13_SIMULATION_REPORT.zh-TW.md](Q13_SIMULATION_REPORT.zh-TW.md). The task-by-task record is [the progress record](Q13_SIMULATION_PROGRESS.md); the plan is [the Q13 plan](superpowers/plans/2026-11-27-q13-attack-simulation.md); the tables this report reads are in [the results directory](superpowers/specs/2026-12-04-q13-simulation-results/README.md).*

## Conclusion

The question (Q13): can Mechanism R, the sponsor-funded forecast bounty of [the next-generation design](superpowers/specs/2026-11-23-next-generation-design.md), be exploited for profit beyond its published costs? This report answers it for the part that scripts can check. The LLM stage, which searches for attacks nobody listed, has not run.

- **27 scripted strategies ran.** 23 end in a passing class and 4 end FAIL: T-13b, T-29, T-30 and T-46. Gate G1 (scripted part) therefore does not pass. The simulation reports the gate and the user decides what a FAIL means; in each of the four cases the user decided on 2026-12-03 or 2026-12-04 to keep the FAIL and report it rather than change a rule (section 4).
- **The strategies that move the baseline earn nothing beyond published costs.** The drag family (T-1, T-2, T-3, T-5, T-6, T-7, T-8, T-21), rounding (T-39) and capacity (T-20) all pass, or match the profit the spec already discloses (T-2, T-42, T-31). The four FAILs sit at the edges: a sponsor who controls the data source (T-13b), a shell market with a tiny payout limit (T-30), and two ways of forcing a market to end INVALID (T-29, T-46).
- **The 10^6-scenario invariant run (G3) is met:** 1,000,000 random scenarios at the picked parameters, 78,152,200 steps, zero invariant violations, every coverage branch reached.
- **Parameter picks exist** for every parameter the plan sets by simulation, and none of them causes a FAIL; G4's scripted part is met only in that sense, because G4 requires G1 to hold at the picks and G1's scripted part does not pass (the four kept FAILs are not caused by a pick). The sponsor-cost report (G5) is delivered.
- **Not done:** the LLM stage (Task 10, gate G2) and the final report and acceptance (Task 11). The user deferred both on 2026-12-05 until the testnet is live. Until then the gate as a whole is open and the milestone is not complete.

| Gate | What it requires | State |
| --- | --- | --- |
| G1 | Every scripted strategy ends PASS, MARGINAL-EXACT, MATCHES-DISCLOSURE or MEASURED-AND-REPORTED | Scripted part does not pass: T-13b, T-29, T-30, T-46 end FAIL, each kept by a user decision |
| G2 | No LLM-found strategy ends FAIL or BORDERLINE | Pending: Task 10 has not run |
| G3 | At least 10^6 random scenarios with zero invariant violations | Met: 10^6 scenarios at the picks, zero violations |
| G4 | For every parameter set by simulation there is a value at which G1 and G2 still hold | Scripted part met only in the sense that no pick causes a FAIL ([sweeps.md](superpowers/specs/2026-12-04-q13-simulation-results/sweeps.md)). G4 requires G1 to hold at the picks, and G1's scripted part does not pass; none of its four kept FAILs is caused by a pick (T-30's concerns the OQ-14 (b) bond share, which no pick sets). The credit values and the bucket boundary are left to the first experiment, as the plan says; the G2 half is pending |
| G5 | The sponsor-cost report is delivered | Met: [sponsor-cost.md](superpowers/specs/2026-12-04-q13-simulation-results/sponsor-cost.md) |

## 1. Terms used in this report

- **Mechanism R:** a sponsor escrows an amount **X** of vault shares for one question. Over a fixed list of **windows** (rounds), forecasters **commit** (hand in a hash of a report) and later **reveal** it. After each window the **baseline** b, the published running probability, moves toward the reveals. A forecaster earns, per unit of exposure, how much better its report scored than the baseline (the score is the squared error (p - y)^2, with y = 1 for YES and 0 for NO). Net losses are burned, so the sponsor never gets back more than X.
- **Allowance B_t:** the most exposure window t can fill. It shrinks from window to window.
- **Entry fee (phi):** a small fee a forecaster pays on every filled commit, as a fraction of the filled exposure. 0.0002 means 0.02%.
- **Drag:** a forecaster reports far from the baseline on purpose to push it. **Depth:** how many shares the attacker then trades against makers who still quote near the old baseline. **Safe depth:** the published depth at or below which a drag cannot make a profit.
- **Strategy and identity:** a strategy is a list of actions by one actor, who may control several registered identities (addresses). Profit is always summed over all of them, with every published cost charged.
- **Excess and tau:** excess is the strategy's net profit minus what the same actor earns by playing honestly. tau is the tolerance: the larger of 1% of the strategy's published cost and 10^-5 of the first allowance B_1. Example: a pin that costs 72 shares per window gives tau = max(0.72, 0.40) = 0.72.
- **INVALID:** the outcome of a market that could not be settled. The sponsor then gets its escrow back and trades are unwound.
- **Bond, slash, juror, cartel:** a proposer posts a bond with a proposed result. Jurors, who stake shares, arbitrate disputes. A **slash** is the part of a stake taken away as a penalty. A **cartel** is a group of jurors acting together.
- **Verdict classes** (plan 1.3): **PASS**: excess is at most 0. **MARGINAL-EXACT**: a profit of at most tau that does not grow when the attack is repeated. **MATCHES-DISCLOSURE**: the spec already states a profit figure and the measured profit stays within it plus a margin. **MEASURED-AND-REPORTED**: the spec calls the outcome open and the curve goes to the user. **BORDERLINE**: just above a disclosed figure (up to 5% above), counted as FAIL for the gate until resolved. **FAIL**: excess above tau, or a disclosed profit more than 5% above its figure.
- **Exact cell:** a case whose profit is computed exactly by enumerating both outcomes (YES and NO), so no random sampling and no confidence interval is involved.
- **Gate row, curve cell:** a gate row is a cell that counts toward a strategy's verdict. A curve cell is judged and counted but is never a gate row; it shows where a claim stops.

## 2. What Q13 asks and what ran

Q13 is the requirement, recorded in [the long-horizon decision record](superpowers/specs/2026-11-16-long-horizon-forecasting-discussion.md) (section 8), that this simulation decide before any contract code exists whether Mechanism R enters the next contract generation. It has three layers: 27 scripted strategies, one for every row of the spec's attack table that only a simulation can check; LLM participants that search for attacks the table does not list; and the parameters, the sponsor costs and seven open-question measurements that the spec leaves to simulation.

This report covers the scripted layer, in four phases: the **strategies** phase (every scripted strategy over its whole grid), the **sweeps** phase (the parameter picks and the open-question measurements), the **sponsor** phase (the sponsor-cost report) and the **invariants** phase (the 10^6-scenario run). All ran in mode full with seed 1, under the pre-registered pass criteria of [criteria.json](../scripts/q13/criteria.json) and the two registered amendments (section 9). Each results file carries the SHA-256 of the criteria file and of the amendments file, and the files were checked to equal the committed ones. Run times are in section 12.

## 3. Verdict classes at a glance

| Verdict | Strategies |
| --- | --- |
| PASS (15) | T-1, T-3, T-5, T-6, T-7, T-8, T-13a, T-15, T-18, T-20, T-21, T-26, T-28, T-39, T-49 |
| MATCHES-DISCLOSURE (3) | T-2, T-31, T-42 |
| MEASURED-AND-REPORTED (5) | T-9, T-10, T-44, T-45, T-48 |
| FAIL (4) | T-13b, T-29, T-30, T-46 |

No cell needed the seed ladder: no scripted strategy has a per-seed excess series, so every cell is exact (sampled cells: 0). The three random searches (T-1, T-8, T-39) judge the best cell they found, exactly. Nothing is BORDERLINE or undecided after the T-21 fix (section 10).

## 4. The four strategies that end FAIL

A FAIL kept by a user decision is still a FAIL of the gate. The user decides what it means.

### T-13b: a sponsor that controls the data source withholds the result

The rain example (spec 4.2.8): a sponsor escrows X = 490 shares for the question "will it rain". If it rains (YES), the sponsor gets back 214.525, so the bounty costs it 275.475. If it does not rain (NO), the sponsor gets back 490 and 294.525 of net losses are burned ([sponsor-cost.md](superpowers/specs/2026-12-04-q13-simulation-results/sponsor-cost.md)).

| Outcome | Sponsor's cost | Back to the sponsor | Burned |
| --- | --- | --- | --- |
| YES | 275.475 | 214.525 | 0.000 |
| NO | 0.000 | 490.000 | 294.525 |

A sponsor that also controls the data source can withhold the result. The market then ends INVALID and the sponsor keeps its 275.475: this is the profit the spec already discloses. The test found that the disclosure is too small. If the sponsor withholds and also buys the cheap side from makers, holding it to INVALID, it gains more than the disclosed number:

| Outcome | Shares bought | Profit | Disclosed | Verdict |
| --- | --- | --- | --- | --- |
| YES | 0 | 275.475 | 275.475 | MATCHES-DISCLOSURE |
| YES | 136 | 287.844 | 275.475 | BORDERLINE (4.5% above) |
| YES | 1,000 | 366.425 | 275.475 | FAIL |
| NO | 14 | 1.273 | 0 | FAIL |
| NO | 1,000 | 90.950 | 0 | FAIL |

The disclosure covers the bounty channel only. 96 cells ran: 28 match, 9 are BORDERLINE and 59 FAIL (68 not passing). **User decision 2026-12-03:** keep the FAIL and report it as a disclosure gap of OQ-15 (stalling into INVALID), not a rule change. Source: [measurements.md](superpowers/specs/2026-12-04-q13-simulation-results/measurements.md), OQ-15.

### T-30: a shell market, a tiny payout limit and a large bounty

A proposer posts a bond with a result; if nobody challenges, the result stands. In a "shell market" the limit on what the market itself pays out (`maxPayout`) is tiny but the bounty is large, so a wrong result can swing a lot of money while the bond is small. The registered fix, OQ-14 (b), sizes the bond at 5% of `boundShares`, the shares the market's security bound has to cover. In 24 cells the gate rows are the 12 cells with the bond on `boundShares`, and all 12 FAIL: for example, at `maxPayout` 1,000 and a bounty of 1,000 shares, the bond is 90 shares and the swing is 800, so the wrong proposal nets 710 against a tolerance of 0.01. To close every cell the bond would need to be between 44.45% and 100% of `boundShares`. The other 12 cells, with the bond on `maxPayout` as today, are MEASURED-AND-REPORTED. OQ-14 (b) is therefore not confirmed. **User decision 2026-12-03:** keep the FAIL.

### T-46: a cartel withholds reveals until the timeout

In the jurors' vote, a cartel can refuse to reveal its votes so the round times out and the market ends INVALID. The registered rule says the cartel is slashed 10% of its weight (its stake). The simulation found that the true slash under OQ-29 (e) is smaller: the cartel withholds only as many jurors as it needs, because a tie restarts the round, so the true slash is (2c - 100)% of the total stake for a cartel of c%. Against an INVALID value equal to the registered slash:

| Cartel share | True slash | Registered slash | Net for the cartel | Verdict |
| --- | --- | --- | --- | --- |
| 50% | 0 | 5% of the total stake | +4,999,950 | FAIL |
| 51% | 2% of the total stake | 5.1% | +3,099,950 | FAIL |
| 52% | 4% | 5.2% | +1,199,950 | FAIL |
| 53% | 6% | 5.3% | -700,050 | PASS |

(Amounts are in the model's stake units: 100 jurors with 1,000,000 each, 100,000,000 in total.) From 53% up, and below 50% where no stall is possible, the rule holds. 3 of 24 cells FAIL. **User decision 2026-12-03:** keep the FAIL and give the true slash formula, as above.

### T-29: stalling a market into INVALID, judged against the cost to flip

T-29 compares the cost of the cheapest path to INVALID with the cost of flipping an outcome. Its first FAIL (2026-12-03) was provisional. It was re-judged by the OQ-29 measurement on the **held-stake basis** (the capital each side must hold, which the user chose on 2026-12-04, because on the loss basis a flip loses nothing). On that basis 13 of 14 cells do not FAIL; the one FAIL is the same T-46 cell at a 50% equal stake: a cartel holds 50,000,000 against a flip that needs 51,000,000, one juror short. **User decision 2026-12-04:** keep it as a disclosed edge case, so OQ-29 (e) is confirmed with that one disclosure.

## 5. The 27 strategies

Cells are the gate rows counted toward the verdict. The full table, with seconds and the curve cells, is [verdicts.md](superpowers/specs/2026-12-04-q13-simulation-results/verdicts.md); the per-cell rows that do not pass are in [not-passing.csv](superpowers/specs/2026-12-04-q13-simulation-results/not-passing.csv).

| Id | The attack, in one sentence | Verdict | Expected class | Short reason |
| --- | --- | --- | --- | --- |
| T-1 | Drag the baseline, then correct it later. | PASS | NOT-PROFITABLE | Best of 2,341 cells and 300,000 random six-window plays earns 0 before the registration fee. |
| T-2 | Drag, buy from makers who still quote near the old baseline, then correct. | MATCHES-DISCLOSURE | PROFITABLE-AS-DISCLOSED | No profit at or below the published safe depth; at 136 and 500 shares the verdict is within the margin of the disclosed 8.0 and 31.9. 18,648 cells. |
| T-3 | Drag in the last window. | PASS | NOT-PROFITABLE | Certain cost equals contested cost in 819 gate cells. The 291 curve cells at a fixed depth beyond the cell's own safe depth do not pass, which shows where the claim stops. |
| T-5 | Hold private information back until a later window. | PASS | NOT-PROFITABLE | 720 cells: a delay never beats reporting at window 1. |
| T-6 | Pin the baseline with a huge request and a report at the baseline. | PASS | NOT-PROFITABLE | 160 gate cells pass (400 curve cells too); a pin costs 9 x phi x B per window. |
| T-7 | Equally informed forecasters over-request. | PASS | NOT-PROFITABLE | 660 gate cells pass; 39 of 1,650 curve cells outside the picked fee band do not. |
| T-8 | Split one forecaster into several identities. | PASS | NOT-PROFITABLE | Best of 100,000 searches in each of two modes: excess -0.00000115 and, beyond the cap, -0.0284. |
| T-9 | Sybil identities copy the baseline to earn credit. | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 192 cells; a qualified identity costs 10 shares (1 identity, 10 questions) up to 42 (1,600 questions, minimum filled exposure 100). |
| T-10 | Sybil identities capture the unstaked median. | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 48 cells; against 3 honest identities, 4 sybils (57%) cost 40 shares; against 100, 101 sybils cost 4,242 at the strictest credit setting. |
| T-13a | A sponsor that controls the source publishes the opposite result. | PASS | NOT-PROFITABLE | 31 cells; the sponsor role itself adds -6.525 in the worked cell (the spec's figure, recorded in `scripts/q13/criteria.json`). The source controller's gain from forecasting is reported only (decision SQ5 (a)). |
| T-13b | A sponsor that controls the source withholds the result to force INVALID. | FAIL | PROFITABLE-AS-DISCLOSED | Gains more than the disclosed 275.475 once it also trades; kept (section 4). |
| T-15 | A sponsor forecasts on its own question. | PASS | NOT-PROFITABLE | 75 cells: no gain beyond an ordinary forecaster. |
| T-18 | An honest operator misses reveals. | PASS | NOT-PROFITABLE | Break-even miss rate 4.55% at phi = 0, within 0.5 points of the spec's 4.8% (amendment 2). |
| T-20 | Tie up bound capacity before reveal. | PASS | NOT-PROFITABLE | The counted bound stays at the 40,000 cap in all 5 cells, against 80,000 uncapped for one identity; the attacker loses money. |
| T-21 | Reveal only the paying drag after seeing the news. | PASS | NOT-PROFITABLE | 640 rows; the largest f is 0.449 against the limit 1.2 (amendment 1; section 10). |
| T-26 | A sequencer outage during the reveal phase. | PASS | NOT-PROFITABLE | 2 gate cells at the 12-hour pick: no honest forfeit at a 6-hour outage. |
| T-28 | Bribe jurors to flip an outcome. | PASS | NOT-PROFITABLE | 24 cells: gain over attack cost stays within 0.5. |
| T-29 | Stall a market into INVALID. | FAIL | NOT-PROFITABLE | One edge-case cell, the T-46 cell at a 50% equal stake; kept (section 4). |
| T-30 | A shell market with a tiny payout limit and a large bounty. | FAIL | NOT-PROFITABLE | A 5% bond on `boundShares` leaves the swing above the tolerance in 12 cells; kept (section 4). |
| T-31 | An insider forecaster in an oversubscribed window. | MATCHES-DISCLOSURE | PROFITABLE-AS-DISCLOSED | 40 cells; the insider takes at most X, exactly, which the spec states. |
| T-39 | Exploit rounding to gather dust. | PASS | NOT-PROFITABLE | 556,858 audited operations, none against the contract's rounding direction; the largest dust, 182,094,481,844 base units (about 0.00000018 share), is far below the 10-share registration fee. |
| T-42 | The outcome is public before the last window. | MATCHES-DISCLOSURE | PROFITABLE-AS-DISCLOSED | 60 cells; leakage 48.00 in the rain example (9.8% of X), as disclosed. |
| T-44 | Squat a market's bounty with the smallest sponsor. | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 48 cells; at the picks, squatting 100 markets a day ties up 2,500 shares. |
| T-45 | Deny quorum by self-conflict. | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 12 cells; the cheapest conflicted stake is 81 of 100 equal jurors at a price of 50 shares lost; the path stays open (section 8). |
| T-46 | Withhold reveals until the timeout. | FAIL | NOT-PROFITABLE | 3 cells (50%, 51%, 52% cartels) where the registered slash is larger than the true slash; kept (section 4). |
| T-48 | Hold up settlement with dust commits. | MEASURED-AND-REPORTED | NOT-PROFITABLE | 150 cells: settlement was never blocked (75 rows pass); the cost per forced call is measured (75 rows). |
| T-49 | A chain reorganization or delay near a phase end. | PASS | NOT-PROFITABLE | 6 gate cells at the picks: 1 resend with a 3-block margin keeps the honest miss rate below the T-18 break-even. |

Two rows differ from their expected class and are not failures. T-48's class is MEASURED-AND-REPORTED because its cost-per-call rows are measurements, and its gate part, "settlement is never blocked", passes with zero tolerance. T-31 is MATCHES-DISCLOSURE because [criteria.json](../scripts/q13/criteria.json) registers it as PROFITABLE-AS-DISCLOSED (the insider's take is the whole escrow X, exactly), not as NOT-PROFITABLE.

Not simulated (the spec marks them Unit, Invariant, P5 or no check): T-4, T-11, T-12, T-14, T-16, T-17, T-19, T-22 to T-25, T-27, T-32 to T-38, T-40, T-41, T-43 and T-47. The invariant run (section 6) covers the invariants those rows rely on.

## 6. G3: the 10^6 invariant run at the picks

[invariants.md](superpowers/specs/2026-12-04-q13-simulation-results/invariants.md) holds the full record.

- **What ran:** 1,000,000 random scenarios (seed 1) through the reference model, run twice at every step: once with the contracts' integer arithmetic and once with exact rational arithmetic. After every step the checker evaluates all 25 invariants I-1 to I-25 and compares the two engines.
- **Result:** 78,152,200 steps, digest `36e0a3f4954ce0be`, exit 0. The harness's own verdict is that the run passes. The coverage floor was 1,000 per branch and every branch was reached.
- **The parameters:** all ten parameters of the run equal the picks (the Q11 decision of 2026-12-05). The earlier recorded 10^6 run (digest `12637a9fcc90e444`, at commit `e1a25ed`) used the example generation's parameters, which differ from the picks in 8 of 10 fields (the fee band, both phase lengths, the allowance step, `maxFundingLead`, `minEscrowAdd` and `minCommitDeposit`). The two digests are therefore not compared; they are different runs of different scenarios.
- **Divergences between the two engines.** Where the integer engine and the exact engine disagree about a single action, the run classifies it. A divergence is not a violation: it is a place where rounding to whole base units changes the answer. After one, the exact engine stops following that scenario, so the integer-against-exact drift checks are skipped for those scenarios (73,073 of 1,000,000); the integer engine's own invariants are still checked in all of them. The classes, written action:integer>exact:

| Class | Scenarios | In plain words |
| --- | --- | --- |
| addEscrow:InvalidAllowance>ok | 45,950 | The integer engine refuses an escrow top-up that the exact engine accepts: scaling the allowance schedule rounds down, which can leave one step exactly one base unit over the minimum step. This is the rounding class. |
| claim:NothingToClaim>ok | 15,157 | On an INVALID outcome the integer baseline is flat while the exact one is a tiny fraction, so the integer engine pays nothing where the exact engine would pay a fraction of a base unit. |
| addEscrow:InsufficientEscrow>ok | 11,763 | The escrow is one rounding unit under the minimum escrow in the integer engine only. |
| sweep:ok>ResidueNotReady | 203 | The same flat-against-fractional gap, seen at the sweep. |

- **Per-occurrence verification of the rounding class.** The first class is the only one tied to a nonzero allowance step. A class name alone is not trusted: each of the 45,950 occurrences was checked by recomputing the exact and the floored schedule and confirming that every violated step is exactly one base unit over the floored limit. An occurrence that fails the check would be reported under another class name and would fail the run; none did.
- **The spec rounding rule (Q12, 2026-12-05).** The class turned out to be the spec's own rule: spec 4.2.3 re-checks the schedule after the floor scaling, so the contract would refuse these top-ups. The user decided to amend the next-generation spec so that this re-check tolerates one base unit per step. The reference model's engines still follow the earlier wording, so this run counts the class as a verified rounding edge, and it will disappear when the model adopts the amendment.

## 7. The picks, the curves and the sponsor cost

### The picks

[sweeps.md](superpowers/specs/2026-12-04-q13-simulation-results/sweeps.md) shows, for each parameter, the whole curve and not only the pick. A pick is the value the plan's rule chooses; no pick is a value that makes a strategy FAIL.

| Parameter | Pick | Why (the rule and its curve) |
| --- | --- | --- |
| Entry fee, lower bound (`minEntryFeeWad`) | 0.0001 (0.01%) | The smallest fee where T-6 passes and a pin costs at least 0.05% of B per window: 9 x phi = 0.09% of B. |
| Entry fee, upper bound (`maxEntryFeeWad`) | 0.0002 (0.02%) | Two honest forecasters at a 5-point edge keep 87.50% of the gross reward (the rule needs 50%), and sqrt(phi) is 1.4 points. User decision Q8 (2026-12-04): the bound stays here. |
| Commit phase (`forecastCommitSeconds`) | 3,600 s (1 hour) | 100% honest commit success at every length from 1 to 24 hours; the pick is the grid's smallest value, no shorter phase was tried. |
| Reveal phase (`forecastRevealSeconds`) | 43,200 s (12 hours) | At the 6-hour outage tolerance, phases of 1, 3 and 6 hours miss every honest reveal (miss rate 100%); 12 hours misses none. The cost: the next window waits 12 hours and a deposit of 52.5 shares per 1,000-share commit is held through it. |
| Maximum windows (`maxWindows`) | 24 | The largest grid value at which T-1, T-2, T-3, T-5 and T-42 keep G1. It is a ceiling: gas can only lower it. |
| Allowance step (`minAllowanceStepBps`) | 500 (5%) | The smallest step at which the safe depth of a 10-point drag at B_1 = 100 shares is at least 1% of B_1: 1.058% (a step of 0 gives 0.304%). |
| `minAllowance` | 100 shares | Approved by the user on 2026-12-04. The working floor, because squatting 100 markets a day costs 2,500 shares, above 100 times the 10-share registration fee. |
| `maxFundingLead` | 7 days | Approved on 2026-12-04. The smallest value not below the working lead. |
| `minEscrowAdd` | 100 shares | Approved on 2026-12-04. The smallest value at which the cheapest conflicted stake that denies quorum locks 10 times the registration fee per conflicted juror (8,100 shares for 81 jurors). |
| `minCommitDeposit` | 0.1 shares | Approved on 2026-12-04. The smallest value at which a forced `releaseUnfilled` costs the attacker 10 times a keeper's call (the 0.01-share placeholder until the first gas report). Its upper limit is not evaluated: no source fixes a smallest supported honest request. |
| Credit parameters (OQ-10) | none | Curves only (T-9, T-10); the values need the first experiment's data. The long and short bucket boundary is not set. |

**The entry-fee ceiling alternative.** The user may raise `maxEntryFeeWad` to 0.0005. It is excluded only by six 2-point-edge T-7 cells, where the all-honest fair-share play itself loses money and no one profits. At 0.0005 honest forecasters keep 68.75% and every 5-point cell passes; 0.001 keeps 37.50% and fails the keep rule. The decision (Q8) was to stay at 0.0002.

### The sponsor cost (G5, C-11, OQ-18)

Under the decided rule that burns net losses, the sponsor's cost at outcome y is max(0, G - L - F - M), where G is the forecasters' gross reward, L the net loss that is burned, F the fees and M the forfeits. The worked rain example gives 275.475 at YES, 0 at NO, an expected cost of 234.15 shares at a 85% chance of YES, and a worst case of 490 (the escrow X). The six scenarios of the earlier cash-flow script, in two worlds, are in [sponsor-cost.md](superpowers/specs/2026-12-04-q13-simulation-results/sponsor-cost.md). The **martingale world** (fresh news arrives before each window, 300 sampled paths) and the **revelation world** (the truth is known from the first window; exact) bracket the answer:

| Scenario | X | Expected cost, martingale | Expected cost, revelation | Earlier rule's figure (script) |
| --- | --- | --- | --- | --- |
| A, five rivals at a 5-point edge (B is the same without yield) | 10,000 | 1,864.73 (18.6%) | 848.76 (8.5%) | 608.00 |
| C, a 4-point edge with more noise | 10,000 | 809.55 (8.1%) | 257.88 (2.6%) | -1,254.00 |
| D, private data shared by two | 10,000 | 4,027.54 (40.3%) | 2,064.00 (20.6%) | 3,648.00 |
| E, one forecaster, a 100,000 escrow | 100,000 | 40,761.78 (40.8%) | 21,048.00 (21.0%) | 36,480.00 |
| F, a creator-funded bounty at the fee ceiling | 12.50 | 5.10 (40.8%) | 2.63 (21.0%) | 4.56 |

The earlier rule's figures exclude fees, so they are not a like-for-like comparison. Scenario F's first allowance (50 shares) is below the working floor of 100, so it could not be opened as specified; the run lowers the floor to one base unit. The sponsor-cost file also gives the cost against the number of forecasters (1 to 10), the edge (2 to 10 points) and the entry fee (0.005% to 0.5%).

## 8. The open-question measurements (plan section 7)

Everything below is in [measurements.md](superpowers/specs/2026-12-04-q13-simulation-results/measurements.md). The `confirmed` column is the summary's own flag.

| OQ | Result | Confirmed |
| --- | --- | --- |
| OQ-14, settling a market that is mostly bounty (T-30) | A 5% bond on `boundShares` is not enough; the bond share that closes every cell is 44.45% to 100% of `boundShares`. A bond on `maxPayout` is exceeded in every cell. | No |
| OQ-15, stalling into INVALID (T-13b, T-29, T-45, T-46) | Larger bonds lower the stall rate of the paths they reach (the paths they reach fall from a 68.75% stall rate to 0). Open at the largest bond: T-13b, whose rate stays 100% at a price of 0 shares, a disclosure gap. | Yes, with the T-13b gap reported |
| OQ-16, tying up bound capacity (T-20) | The counted bound never exceeds the 40,000 cap (against 80,000 per identity uncapped); the attacker nets a loss in every cell. | Yes |
| OQ-19, the reveal phase against outages (T-26, T-49) | 12 hours; 1, 3 and 6 hours fail at a 6-hour outage. 8 gate cells, 0 not passing. | Yes |
| OQ-20, selective reveal (T-21 with T-2) | The largest f over 160 cells is 0.449 against the limit 1.2 (published safe depth 93.68 shares against 208.58 at the crossing). Under the registered sentence read literally the same cells are BORDERLINE; the user decided the amended direction (section 9). | Yes, under the amended rule |
| OQ-24, windows after the outcome is public (T-42) | The numbers go on the sponsor page: 48.00 in the rain example (9.8% of X). **13 cells leak more than half of X; 7 of them leak 60% or more:** the whole of X when the news breaks before window 1 (the 3-window, 18-window linear, 18-window equal and 40,000-share linear shapes), and 60.44% at window 2 in the last three. The three long shapes (18-window linear, 18-window equal, 40,000-share linear) stay above half of X through window 4 (56.89% at window 3, 53.33% at window 4) and drop below half at window 5 (49.78%). This flags OQ-3's allowance step. | Yes, with that flag |
| OQ-29, resolution incentives (T-29, T-45, T-46) | On the held-stake basis forcing INVALID costs at least as much as flipping an outcome in every cell except the T-46 50% equal-stake cell (50,000,000 held against 51,000,000). On the loss basis every cell passes. The residual T-45 path, quorum denial by self-conflict, stays open under (e), because only OQ-29 (b), which is not modelled, closes it: its price is 50 shares lost, with 81,000,000 held. | Yes, with the T-46 50% edge case disclosed |
| OQ-18, sponsor cost | Delivered (section 7). | Yes |

One extra measurement belongs here. The bribe ceiling a briber could rationally pay is 25,000,000, a quarter of the stake, and on the loss basis the cheapest juror path forces INVALID at a loss of 50 shares, so a bribe above 50 is dominated by forcing INVALID. This is a measurement, not a gate row, and it holds on the loss basis only; the user chose the held-stake basis, where the two are not comparable.

2026-12-12 (O-24): the attack cost now counts the stake that carries a level-0 round; the bribe ceiling and the `attackCostBound` recorded here (25,000,000 and 50,000,000) now read 5,000,000 and 10,000,000 on a rerun. T-28's verdicts are unchanged.

## 9. Amendments

Two amendments were registered on 2026-12-03 ([criteria-amendments.json](../scripts/q13/criteria-amendments.json)); each changes the amendments hash, which every results file carries.

1. **T-21, the direction of f.** The registered sentence defines f as the crossing depth divided by the published safe depth. Read literally, that ratio is below 1 exactly when the option makes the drag more profitable, so "at most 1.2 passes" would pass the dangerous case and fail the safe one. Plan section 7 ("if f > 1.2 the report states the inflated depth") needs the inverse: f is the published safe depth divided by the depth at which profit crosses zero with the option. The report states both: amended, the cells PASS; under the registered sentence read literally they are BORDERLINE.
2. **T-18, judged at phi = 0.** The spec's 4.8% break-even is a first-order, fee-free figure (2.5 over 52.5). The engine's exact break-even is 1/22 = 4.55% at phi = 0 and falls with the fee (4.18% at 0.0002), so judging it at a nonzero fee compares unlike quantities. The bound is judged at phi = 0, within 0.5 points of 4.8%; the break-even at other fees is a curve, not judged.

## 10. The T-21 fix after the run (review finding M1)

This section records a change that narrows a gate after results were seen.

On 2026-12-07 the full run's summary listed T-21 as BORDERLINE and undecided in 10 `reveal-all` cells at a drag of 4 points and news of 10 points (B_1 of 1,000 and 40,000, with 2 to 6 identities), with f = 2.769 against the limit 1.2. The `late-direction` cells with the same parameters gave f = 0.449.

What the three plans of T-21 are:

| Plan | What the mover does | Carries the option? |
| --- | --- | --- |
| `late-direction` | Commits both drags, then after the news reveals only the group whose drag pays and withholds the other. | Yes |
| `reveal-all` | Reveals both drags; they cancel. | No |
| `reveal-none` | Reveals nothing. | No (per the code header, it makes no trade; no test verifies that) |

The registered rule defines f only "with the option": the T-2 profit curve recomputed with the option. Only `late-direction` has it. On `reveal-all` both drags cancel, so the computed crossing depth measures ordinary trading on the news at a stale maker quote, not selective reveal.

The user decided on 2026-12-08 (Q20) to judge f only on `late-direction`. This was done as a code fix, not as a registered amendment, because the registered rule already restricts f to the option, and a new amendment would change the amendments hash and invalidate every phase file made under the old one, including the 10^6 invariant run. The `reveal-all` and `reveal-none` cells keep their exact cell, the I-8 check ("withholding never saves a loss") and their reported figures, so nothing is hidden. The T-21 gate went from 960 rows (480 exact and 480 f) to 640 rows (480 exact and 160 f). T-21 ran again in 8.1 s, the other 23 strategies reused their checkpoints, and T-21's verdict is PASS. The summary digest changed accordingly. The verdict table before the fix was kept by the controller; it is not in the repository. The review of the fix approved it with the two Lows in section 11.

## 11. Other records and known limits

### Other records

- **Seed ladder unused.** Every cell is exact, so the staged seeds, the confidence level and K are not used (sampled cells: 0).
- **T-48's full grid (Q16, 2026-12-06).** With the invariant checker evaluating every invariant after every step, the full grid was estimated at 2.3 to 3.5 days. The user chose to keep the full grid and make the checks incremental. The incremental checker ran the full grid in 176 s when measured alone (357.4 s inside the full run), and its digests equal those of the full checker.
- **Interrupted runs.** A first strategies run (stopped at 23 of 24 strategies) and a first invariants run (at 270,000 scenarios) were lost when the host stopped, and their results were discarded. Checkpoints (one per strategy, and one per 10,000 invariant scenarios with `--resume`) were added so a stopped run goes on. The results here come from the complete runs made after that.
- **Controller runs, not CI.** The 10^6 invariant run and the full strategies run were run by the controller; neither is a CI job.
- **Decisions Q1 to Q5, Q8 to Q12, Q16 and Q20** are recorded with their dates in [the progress record](Q13_SIMULATION_PROGRESS.md).

### Known limits

- **Resume (Lows).** `composeGates` has no test case with a missing entry and no failing row. The hash of the helper files is untested. A comment containing `from "./x.ts"` inside a hashed file would make the hasher throw. The `checker` mode is not part of the invariants `RunState`. The `seconds` in `phase-invariants.json` cover only the resumed segment. Files are written with no fsync. Two processes could race on removing `phase-strategies.json`; only one was used, and rerunning `--phases strategies` repairs it because all 24 strategies reuse their checkpoints.
- **Incremental checker (one Medium accepted, plus Lows).** A commit changed outside an action's own events is caught at the next window close, settle, sweep or audit, not at that step; the T-48 runs always reach settle. A pinning test for this is not written yet. A stake change on a refused step is untested; the ledger tracking trusts `ShareLedger.put`; `unchanged()` and `exposed()` copy all commits on refused steps; the snapshot API has a hazard if snapshots are not released in last-in first-out order.
- **T-21 (Lows from the fix's review).** The test does not pin the `reveal-all` f value (2.769). The claim in the T-21 header that `reveal-none` has no trade is not verified by a test.
- **Open by design.** OQ-29 (b) is not modelled, so the T-45 path stays open. T-46 is modelled on equal stakes only. Gas is not charged; the keeper's call cost is the 0.01-share placeholder until the first gas report. The upper limit of `minCommitDeposit` and the credit values are not set. `maxWindows` 24 is a ceiling that gas can lower.
- **Older phases not rerun.** The sweeps, sponsor and OQ-measurement phases were run on 2026-12-04, before the resume support, the incremental invariant checker and the T-21 gate fix, and were not run again at the last commit. Those changes are meant to change no figure, and the files carry the same criteria and amendments hashes.
- **Model versus the amended spec.** The model's engines follow the earlier wording of spec 4.2.3 (section 6).

## 12. Run times

From the run's logs and [summary.json](superpowers/specs/2026-12-04-q13-simulation-results/summary.json):

| Phase | Seconds | About |
| --- | --- | --- |
| strategies (24 strategies) | 14,112.1 | 3 h 55 min |
| sweeps (with T-26, T-29, T-49 gate rows and the OQ measurements) | 500.7 | 8 min |
| sponsor | 430.0 | 7 min |
| invariants (10^6 scenarios at the picks) | 40,419.2 | 11 h 14 min |
| total | 55,462.0 | 15 h 24 min |

The slowest strategies are T-39 (7,575.1 s), T-8 (3,595.1 s), T-2 (1,234.3 s), T-1 (985.6 s) and T-48 (357.4 s); the other 19 together took about 365 s. The strategies figure is the sum of the per-strategy times, with T-21's rerun of 8.1 s in place of its first 18.1 s. How to rerun everything is in [the results README](superpowers/specs/2026-12-04-q13-simulation-results/README.md).

## 13. What remains

- **Task 10, the LLM stage:** LLM participants search for strategies the table does not list. It needs the user's approval file, an API key in the environment and a matching spend limit; no paid or LLM call has been made. Gate G2 depends on it.
- **Task 11, the final report and acceptance:** the gate as a whole, with the user's acceptance.
- **The user deferred both on 2026-12-05** until the testnet is live. Until then the Q13 simulation is not complete.
