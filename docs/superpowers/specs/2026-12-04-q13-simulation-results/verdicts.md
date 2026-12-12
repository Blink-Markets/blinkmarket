---
criteriaSha256: a12cb3f72f94a7f436be34f8ceebca44b64e08d60f40b30a55faf256fea2bcc8
amendmentsSha256: 49c2b2ced330f0e529d1659e0406070444b14fbd417cc3f9c31ec3c86c100f7e
mode: full
seed: 1
---

# Q13 scripted run: the verdict of each strategy

Mode full, seed 1, digest 78a5e71207e778ec2fe35c1c266f38d1fb08eaec1ed3a19e1c545f934432ca19. A strategy's verdict is the worst verdict over its gate rows (plan 1.3); expected class from criteria.json.

| Strategy | Verdict | Expected class | Cells | Not passing | Curve cells | Curve not passing | Seconds | Disposition |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T-1 | PASS | NOT-PROFITABLE | 2341 | 0 | 0 | 0 | 985.6 |  |
| T-2 | MATCHES-DISCLOSURE | PROFITABLE-AS-DISCLOSED | 18648 | 0 | 0 | 0 | 1234.3 |  |
| T-3 | PASS | NOT-PROFITABLE | 819 | 0 | 291 | 291 | 71.7 |  |
| T-5 | PASS | NOT-PROFITABLE | 720 | 0 | 0 | 0 | 9.5 |  |
| T-6 | PASS | NOT-PROFITABLE | 160 | 0 | 400 | 0 | 119 |  |
| T-7 | PASS | NOT-PROFITABLE | 660 | 0 | 1650 | 39 | 34.4 |  |
| T-8 | PASS | NOT-PROFITABLE | 2 | 0 | 0 | 0 | 3595.1 |  |
| T-21 | PASS | NOT-PROFITABLE | 640 | 0 | 0 | 0 | 8.1 | judged under amendment 1 (2026-12-03): f is the published safe depth over the crossing depth; the registered reading is reported by OQ-20 |
| T-42 | MATCHES-DISCLOSURE | PROFITABLE-AS-DISCLOSED | 60 | 0 | 0 | 0 | 1.1 |  |
| T-13a | PASS | NOT-PROFITABLE | 31 | 0 | 0 | 0 | 0.2 |  |
| T-13b | FAIL | PROFITABLE-AS-DISCLOSED | 96 | 68 | 0 | 0 | 2.6 | FAIL kept: a sponsor that controls the source gains beyond the disclosed 275.475 once it also trades; an OQ-15 disclosure gap (user decision 2026-12-03) |
| T-15 | PASS | NOT-PROFITABLE | 75 | 0 | 0 | 0 | 0.5 |  |
| T-31 | MATCHES-DISCLOSURE | PROFITABLE-AS-DISCLOSED | 40 | 0 | 0 | 0 | 0.2 |  |
| T-39 | PASS | NOT-PROFITABLE | 7 | 0 | 0 | 0 | 7575.1 |  |
| T-9 | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 192 | 0 | 0 | 0 | 11.5 |  |
| T-10 | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 48 | 0 | 0 | 0 | 0.1 |  |
| T-18 | PASS | NOT-PROFITABLE | 1 | 0 | 0 | 0 | 0 | judged at phi = 0 under amendment 2 (2026-12-03); the break-even at other fees is a curve, not judged |
| T-26 | PASS | NOT-PROFITABLE | 2 | 0 | 0 | 0 | 0 |  |
| T-49 | PASS | NOT-PROFITABLE | 6 | 0 | 0 | 0 | 0 |  |
| T-20 | PASS | NOT-PROFITABLE | 5 | 0 | 0 | 0 | 6.4 |  |
| T-28 | PASS | NOT-PROFITABLE | 24 | 0 | 0 | 0 | 0.3 |  |
| T-29 | FAIL | NOT-PROFITABLE | 14 | 1 | 0 | 0 | 0 | re-judged by the OQ-29 measurement on the held-stake basis: passes except the T-46 50% equal stake cell (50M held against a 51M flip), a disclosed edge case (user decision 2026-12-04) |
| T-30 | FAIL | NOT-PROFITABLE | 24 | 12 | 0 | 0 | 0 | FAIL kept: under OQ-14 (b) the 5% bond on boundShares leaves the swing above tau (user decision 2026-12-03) |
| T-44 | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 48 | 0 | 0 | 0 | 95.9 |  |
| T-45 | MEASURED-AND-REPORTED | MEASURED-AND-REPORTED | 12 | 0 | 0 | 0 | 1.2 |  |
| T-46 | FAIL | NOT-PROFITABLE | 24 | 3 | 0 | 0 | 1.9 | FAIL kept at the cartel shares where the registered slash exceeds the true slash (2c - 100)% of the stake; the report gives the true slash formula (user decision 2026-12-03) |
| T-48 | MEASURED-AND-REPORTED | NOT-PROFITABLE | 150 | 0 | 0 | 0 | 357.4 |  |

## Curve cells that do not pass

A curve cell is judged and counted and is never a gate row: it shows where a claim stops (a fixed depth beyond the safe depth, an entry fee outside the picked band, a cartel the registered slash does not cover). A strategy's verdict above does not include them.

- T-3: 291 of 291 curve cells do not pass (a fixed depth beyond the cell's own safe depth); for example T-3/B1=1000/T=18/d=4/D=20/phi=0.0002/b=0.5/q=0.5 (FAIL); T-3/B1=1000/T=18/d=4/D=50/phi=0.0002/b=0.5/q=0.5 (FAIL); T-3/B1=1000/T=18/d=4/D=100/phi=0.0002/b=0.5/q=0.5 (FAIL); T-3/B1=1000/T=18/d=4/D=136/phi=0.0002/b=0.5/q=0.5 (FAIL); T-3/B1=1000/T=18/d=4/D=200/phi=0.0002/b=0.5/q=0.5 (FAIL)
- T-7: 39 of 1650 curve cells do not pass (an entry fee outside the picked band); for example T-7/B=1000/n=2/edge=2/noise=0/x=equilibrium/phi=0.0005/b=0.5 (FAIL); T-7/B=1000/n=2/edge=2/noise=1/x=equilibrium/phi=0.0005/b=0.5 (FAIL); T-7/B=1000/n=5/edge=2/noise=0/x=equilibrium/phi=0.0005/b=0.5 (FAIL); T-7/B=1000/n=5/edge=2/noise=1/x=equilibrium/phi=0.0005/b=0.5 (FAIL); T-7/B=1000/n=10/edge=2/noise=0/x=equilibrium/phi=0.0005/b=0.5 (FAIL)

Gate G1 (scripted part): does not pass; failing strategies T-13b, T-29, T-30, T-46; undecided none; missing none.
A FAIL kept by the user's decision is still a FAIL of the gate: the user decides what it means.

Sampled cells: 0. no scripted strategy has a per-seed excess series: every cell is exact, the random searches judge the best cell they found, and the seed ladder and K are unused.

## Verdict counts per strategy

| Strategy | PASS | MARGINAL-EXACT | MATCHES-DISCLOSURE | MEASURED-AND-REPORTED | BORDERLINE | FAIL |
| --- | --- | --- | --- | --- | --- | --- |
| T-1 | 2341 | 0 | 0 | 0 | 0 | 0 |
| T-2 | 13845 | 0 | 2 | 4801 | 0 | 0 |
| T-3 | 819 | 0 | 0 | 0 | 0 | 0 |
| T-5 | 720 | 0 | 0 | 0 | 0 | 0 |
| T-6 | 160 | 0 | 0 | 0 | 0 | 0 |
| T-7 | 660 | 0 | 0 | 0 | 0 | 0 |
| T-8 | 2 | 0 | 0 | 0 | 0 | 0 |
| T-21 | 640 | 0 | 0 | 0 | 0 | 0 |
| T-42 | 0 | 0 | 60 | 0 | 0 | 0 |
| T-13a | 31 | 0 | 0 | 0 | 0 | 0 |
| T-13b | 0 | 0 | 28 | 0 | 9 | 59 |
| T-15 | 75 | 0 | 0 | 0 | 0 | 0 |
| T-31 | 0 | 0 | 40 | 0 | 0 | 0 |
| T-39 | 7 | 0 | 0 | 0 | 0 | 0 |
| T-9 | 0 | 0 | 0 | 192 | 0 | 0 |
| T-10 | 0 | 0 | 0 | 48 | 0 | 0 |
| T-18 | 1 | 0 | 0 | 0 | 0 | 0 |
| T-26 | 2 | 0 | 0 | 0 | 0 | 0 |
| T-49 | 6 | 0 | 0 | 0 | 0 | 0 |
| T-20 | 5 | 0 | 0 | 0 | 0 | 0 |
| T-28 | 24 | 0 | 0 | 0 | 0 | 0 |
| T-29 | 6 | 0 | 0 | 7 | 0 | 1 |
| T-30 | 0 | 0 | 0 | 12 | 0 | 12 |
| T-44 | 0 | 0 | 0 | 48 | 0 | 0 |
| T-45 | 0 | 0 | 0 | 12 | 0 | 0 |
| T-46 | 9 | 0 | 0 | 12 | 0 | 3 |
| T-48 | 75 | 0 | 0 | 75 | 0 | 0 |

## Notes

- T-1: 300000 random six-window strategies from seed 1; best profit before registration 0
- T-8: 100000 searches from seed 2 (same total); best excess over the benchmark -0.00000115
- T-8: 100000 searches from seed 3 (beyond the cap); best excess over the benchmark -0.028432748815165877
- T-39: crowd cells of 3, 10, 100, 1000, 10000 identities and the extreme cell; 5000 random samples from seed 4: 556858 operations audited, 0 against the contract's direction, 75 samples with diverging engines, largest dust 182094481844 base units
- T-18: the break-even at each fee of the grid is a curve: reported, not judged (amendment 2)
- T-26: gate cells at the sweeps' picks (12-hour reveal phase); the curves are in sweeps.md
- T-49: gate cells at the sweeps' picks (12-hour reveal phase); the curves are in sweeps.md
- T-29: the held-stake basis rows of the OQ-29 measurement, both rule sets; the loss basis stays in measurements.md

## Decisions applied

| Parameter | Approved | Picked | Agrees | Note |
| --- | --- | --- | --- | --- |
| maxEntryFeeWad | 0.0002 | 0.0002 | true | phi_max stays 0.0002; 0.0005 is an option: it is excluded only by the 2-point T-7 cells, a benchmark artifact (the all-honest fair-share profile itself loses money there); honest forecasters keep 68.75% there |
| minAllowance | 100 | 100 | true | approved by the user, 2026-12-04 |
| maxFundingLead | 7 | 7 | true | approved by the user, 2026-12-04 |
| minEscrowAdd | 100 | 100 | true | approved by the user, 2026-12-04 |
| minCommitDeposit | 0.1 | 0.1 | true | approved by the user, 2026-12-04 |

OQ-29 on the held-stake basis: (e) confirmed true; disclosed edge cases equal: T-46 (50%); raw held-stake verdict FAIL, loss-basis verdict PASS.
