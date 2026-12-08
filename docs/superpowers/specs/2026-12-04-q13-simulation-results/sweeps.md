---
criteriaSha256: a12cb3f72f94a7f436be34f8ceebca44b64e08d60f40b30a55faf256fea2bcc8
amendmentsSha256: 49c2b2ced330f0e529d1659e0406070444b14fbd417cc3f9c31ec3c86c100f7e
mode: full
seed: 1
---

## Picks

| parameter | OQ | status | value | unit | rule | note |
| --- | --- | --- | --- | --- | --- | --- |
| minEntryFeeWad | OQ-2 | picked | 0.0001 | fraction of the filled exposure | T-6 passes and a 9 x B pin costs at least 0.05% of B; T-7 keeps G1 | = 100000000000000 in WAD |
| maxEntryFeeWad | OQ-2 | picked | 0.0002 | fraction of the filled exposure | two honest forecasters at a 5-point edge keep at least 50% of the gross reward, sqrt(phi) is within 5 points, G1 holds | = 200000000000000 in WAD |
| forecastCommitSeconds | OQ-5 | picked | 3600 | seconds | at least 99.9% honest commit success at twice the slowest reference polling interval (30 s, examples/agents/src/roles/forecaster.ts) | the grid's smallest value: no shorter phase was tried |
| forecastRevealSeconds | OQ-19 | picked | 43200 | seconds | T-26 at the 6-hour tolerance: above the outage by two retry intervals, honest miss rate below a tenth of the T-18 break-even, at every entry-fee pick; T-49 gate cells judged |  |
| maxWindows | OQ-3 | picked | 24 | windows | the largest value at which T-1, T-2, T-3, T-5 and T-42 keep G1 (a ceiling: gas can only lower it) |  |
| minAllowance | OQ-25 (c) | proposal | 100 | shares | the working floor unless the capital to squat 100 markets a day is below 100 x the registration fee (T-44) | needs the user's approval (a sybil limit, P5 R5) |
| maxFundingLead | OQ-25 (c) | proposal | 7 | days | the smallest value not below the working lead (T-44) | needs the user's approval |
| minAllowanceStepBps | OQ-3 | picked | 500 | basis points | the smallest step at which the safe depth at a 10-point drag, phi = 0.0001 and B_1 = 100 shares is at least 1% of B_1 (T-2, T-3) |  |
| minEscrowAdd | OQ-4 (c) | proposal | 100 | shares | the smallest value at which the cheapest conflicted stake that denies quorum locks 10 x the registration fee for every conflicted juror (T-45) | needs the user's approval |
| minCommitDeposit | OQ-26 (b) | proposal | 0.1 | shares | the smallest value at which a forced releaseUnfilled costs the attacker 10 x a call (the 0.01-share placeholder until the first gas report) (T-48) | needs the user's approval; the upper limit is a fraction of the smallest supported honest request's deposit, and no source fixes a smallest supported request, so the rule's upper limit is not evaluated |
| credit | OQ-10 | curves only | none | alpha, n_min, minimum filled exposure | T-9 and T-10 curves: qualifying sybils and their cost; the values are set with the first experiment's data (OQ-10 (b)) |  |
| creditBucketBoundary | OQ-10 | not set | none | horizon | the long and short bucket boundary needs the first experiment's horizons (record 12.11) and is not set here |  |

A proposal is a value for the user to approve; it is not settled. No pick is a value that makes a strategy FAIL.

## entryFeeRate (OQ-2)

T-6 and T-7 at each fee. The pin is the spec's 9 x B; the honest share is the worst noise of the T-7 grid at a 5-point edge.

| phi | T-6 | T-7 | 9 phi (pin cost / B) | two honest keep | sqrt(phi), points |
| --- | --- | --- | --- | --- | --- |
| 0.00005 | 80 cells, 0 not passing | 330 cells, 0 not passing | 0.0450% | 96.88% | 0.7 |
| 0.0001 | 80 cells, 0 not passing | 330 cells, 0 not passing | 0.0900% | 93.75% | 1.0 |
| 0.0002 | 80 cells, 0 not passing | 330 cells, 0 not passing | 0.1800% | 87.50% | 1.4 |
| 0.0005 | 80 cells, 0 not passing | 330 cells, 6 not passing | 0.4500% | 68.75% | 2.2 |
| 0.001 | 80 cells, 0 not passing | 330 cells, 6 not passing | 0.9000% | 37.50% | 3.2 |
| 0.002 | 80 cells, 0 not passing | 330 cells, 9 not passing | 1.8000% | -25.00% | 4.5 |
| 0.005 | 80 cells, 0 not passing | 330 cells, 18 not passing | 4.5000% | -212.50% | 7.1 (above the limit) |
- phi 0.0005: FAIL T-7/B=1000/n=2/edge=2/noise=0/x=equilibrium/phi=0.0005/b=0.5: repeating the strategy 10 times grows the excess to 0.300000
- phi 0.0005: FAIL T-7/B=1000/n=2/edge=2/noise=1/x=equilibrium/phi=0.0005/b=0.5: repeating the strategy 10 times grows the excess to 0.700000
- phi 0.0005: FAIL T-7/B=1000/n=5/edge=2/noise=0/x=equilibrium/phi=0.0005/b=0.5: repeating the strategy 10 times grows the excess to 0.072000
- phi 0.0005: FAIL T-7/B=1000/n=5/edge=2/noise=1/x=equilibrium/phi=0.0005/b=0.5: repeating the strategy 10 times grows the excess to 0.208000
- phi 0.0005: FAIL T-7/B=1000/n=10/edge=2/noise=0/x=equilibrium/phi=0.0005/b=0.5: repeating the strategy 10 times grows the excess to 0.028000
- phi 0.0005: FAIL T-7/B=1000/n=10/edge=2/noise=1/x=equilibrium/phi=0.0005/b=0.5: repeating the strategy 10 times grows the excess to 0.092000
- phi 0.001: FAIL T-7/B=1000/n=2/edge=2/noise=0/x=equilibrium/phi=0.001/b=0.5: the exact excess 0.240000 is above tau 0.101000
- phi 0.001: FAIL T-7/B=1000/n=2/edge=2/noise=1/x=equilibrium/phi=0.001/b=0.5: the exact excess 0.297500 is above tau 0.100750
- phi 0.001: FAIL T-7/B=1000/n=5/edge=2/noise=0/x=equilibrium/phi=0.001/b=0.5: repeating the strategy 10 times grows the excess to 0.816000
- phi 0.001: FAIL T-7/B=1000/n=5/edge=2/noise=1/x=equilibrium/phi=0.001/b=0.5: the exact excess 0.106400 is above tau 0.100480
- phi 0.001: FAIL T-7/B=1000/n=10/edge=2/noise=0/x=equilibrium/phi=0.001/b=0.5: repeating the strategy 10 times grows the excess to 0.384000
- phi 0.001: FAIL T-7/B=1000/n=10/edge=2/noise=1/x=equilibrium/phi=0.001/b=0.5: repeating the strategy 10 times grows the excess to 0.511000
- phi 0.002: FAIL T-7/B=1000/n=2/edge=2/noise=0/x=equilibrium/phi=0.002/b=0.5: the exact excess 0.720000 is above tau 0.101000
- phi 0.002: FAIL T-7/B=1000/n=2/edge=2/noise=1/x=equilibrium/phi=0.002/b=0.5: the exact excess 0.786250 is above tau 0.100750
- phi 0.002: FAIL T-7/B=1000/n=2/edge=5/noise=3/x=equilibrium/phi=0.002/b=0.5: the exact excess 0.120000 is above tau 0.104000
- phi 0.002: FAIL T-7/B=1000/n=5/edge=2/noise=0/x=equilibrium/phi=0.002/b=0.5: the exact excess 0.268800 is above tau 0.100640
- phi 0.002: FAIL T-7/B=1000/n=5/edge=2/noise=1/x=equilibrium/phi=0.002/b=0.5: the exact excess 0.299200 is above tau 0.100480
- phi 0.002: FAIL T-7/B=1000/n=5/edge=5/noise=3/x=equilibrium/phi=0.002/b=0.5: repeating the strategy 10 times grows the excess to 0.288000
- phi 0.002: FAIL T-7/B=1000/n=10/edge=2/noise=0/x=equilibrium/phi=0.002/b=0.5: the exact excess 0.131200 is above tau 0.100360
- phi 0.002: FAIL T-7/B=1000/n=10/edge=2/noise=1/x=equilibrium/phi=0.002/b=0.5: the exact excess 0.147050 is above tau 0.100270
- phi 0.002: FAIL T-7/B=1000/n=10/edge=5/noise=3/x=equilibrium/phi=0.002/b=0.5: repeating the strategy 10 times grows the excess to 0.112000
- phi 0.005: FAIL T-7/B=1000/n=2/edge=2/noise=0/x=equilibrium/phi=0.005/b=0.5: the exact excess 2.208000 is above tau 0.101000
- phi 0.005: FAIL T-7/B=1000/n=2/edge=2/noise=1/x=equilibrium/phi=0.005/b=0.5: the exact excess 2.279500 is above tau 0.100750
- phi 0.005: FAIL T-7/B=1000/n=2/edge=5/noise=0/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.937500 is above tau 0.106250
- phi 0.005: FAIL T-7/B=1000/n=2/edge=5/noise=1/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.988000 is above tau 0.106000
- phi 0.005: FAIL T-7/B=1000/n=2/edge=5/noise=2/x=equilibrium/phi=0.005/b=0.5: the exact excess 1.145500 is above tau 0.105250
- phi 0.005: FAIL T-7/B=1000/n=2/edge=5/noise=3/x=equilibrium/phi=0.005/b=0.5: the exact excess 1.428000 is above tau 0.104000
- phi 0.005: FAIL T-7/B=1000/n=5/edge=2/noise=0/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.861120 is above tau 0.100640
- phi 0.005: FAIL T-7/B=1000/n=5/edge=2/noise=1/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.894880 is above tau 0.100480
- phi 0.005: FAIL T-7/B=1000/n=5/edge=5/noise=0/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.300000 is above tau 0.104000
- phi 0.005: FAIL T-7/B=1000/n=5/edge=5/noise=1/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.320320 is above tau 0.103840
- phi 0.005: FAIL T-7/B=1000/n=5/edge=5/noise=2/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.385120 is above tau 0.103360
- phi 0.005: FAIL T-7/B=1000/n=5/edge=5/noise=3/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.505920 is above tau 0.102560
- phi 0.005: FAIL T-7/B=1000/n=10/edge=2/noise=0/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.426880 is above tau 0.100360
- phi 0.005: FAIL T-7/B=1000/n=10/edge=2/noise=1/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.444620 is above tau 0.100270
- phi 0.005: FAIL T-7/B=1000/n=10/edge=5/noise=0/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.137500 is above tau 0.102250
- phi 0.005: FAIL T-7/B=1000/n=10/edge=5/noise=1/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.147680 is above tau 0.102160
- phi 0.005: FAIL T-7/B=1000/n=10/edge=5/noise=2/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.180380 is above tau 0.101890
- phi 0.005: FAIL T-7/B=1000/n=10/edge=5/noise=3/x=equilibrium/phi=0.005/b=0.5: the exact excess 0.242080 is above tau 0.101440

phi_max stays 0.0002. phi 0.0005 is excluded only by T-7 FAILs in 6 equilibrium cells at a 2-point edge (n = 2, 5, 10; noise 0, 1): the equilibrium request is below the fair share, and the all-honest fair-share benchmark itself loses money, so no one profits there.

- n = 2, noise 0: request 200 against a fair share of 500, net -0.02 per forecaster, all-honest benchmark -0.05; the edge is below sqrt(phi).
- n = 2, noise 1: request 150 against a fair share of 500, net -0.03 per forecaster, all-honest benchmark -0.1; the edge is below sqrt(phi).
- n = 5, noise 0: request 128 against a fair share of 200, net -0.0128 per forecaster, all-honest benchmark -0.02; the edge is below sqrt(phi).
- n = 5, noise 1: request 96 against a fair share of 200, net -0.0192 per forecaster, all-honest benchmark -0.04; the edge is below sqrt(phi).
- n = 10, noise 0: request 72 against a fair share of 100, net -0.0072 per forecaster, all-honest benchmark -0.01; the edge is below sqrt(phi).
- n = 10, noise 1: request 54 against a fair share of 100, net -0.0108 per forecaster, all-honest benchmark -0.02; the edge is below sqrt(phi).

Every net in these cells is negative. A 2-point edge is below sqrt(phi) = 2.2 points (plan section 5: such an edge is not worth reporting). At the 5-point edge 132 of 132 T-7 cells pass.
Alternative for the user: phi 0.0005. The honest forecasters keep 68.75% at the worst noise (sqrt(phi) = 2.2 points). phi 0.001 keeps 37.50%, below the keep rule's line; phi 0.002 keeps -25.00%, below the keep rule's line; phi 0.005 keeps -212.50%, below the keep rule's line.

## forecastCommitSeconds (OQ-5)

The reference agents' loop runs every 2 s (`TICK_MS`, examples/agents/src/main.ts); the slowest a forecaster looks at an idle market again is 30 s (`WINDOW_RECHECK_SECONDS`, examples/agents/src/roles/forecaster.ts). The rule uses the slowest, at twice.

| phase (h) | phase in the engine (s) | last second taken | at the end | honest commit success |
| --- | --- | --- | --- | --- |
| 1 | 3600 | true | WindowNotOpen | 100.000% |
| 2 | 7200 | true | WindowNotOpen | 100.000% |
| 4 | 14400 | true | WindowNotOpen | 100.000% |
| 8 | 28800 | true | WindowNotOpen | 100.000% |
| 24 | 86400 | true | WindowNotOpen | 100.000% |

## forecastRevealSeconds (OQ-19), T-26 and T-49

T-26 at phi 0.0001, outage tolerance 6 h, retry every 15 min:

| phase (h) | honest miss rate | reference (T-18 break-even) | verdict | outage + 2 retries fit | qualifies |
| --- | --- | --- | --- | --- | --- |
| 1 | 100.000% | 4.364% | FAIL | false | false |
| 3 | 100.000% | 4.364% | FAIL | false | false |
| 6 | 100.000% | 4.364% | FAIL | false | false |
| 12 | 0.000% | 4.364% | PASS | true | true |
| 24 | 0.000% | 4.364% | PASS | true | true |
| 48 | 0.000% | 4.364% | PASS | true | true |

T-26 at phi 0.0002, outage tolerance 6 h, retry every 15 min:

| phase (h) | honest miss rate | reference (T-18 break-even) | verdict | outage + 2 retries fit | qualifies |
| --- | --- | --- | --- | --- | --- |
| 1 | 100.000% | 4.182% | FAIL | false | false |
| 3 | 100.000% | 4.182% | FAIL | false | false |
| 6 | 100.000% | 4.182% | FAIL | false | false |
| 12 | 0.000% | 4.182% | PASS | true | true |
| 24 | 0.000% | 4.182% | PASS | true | true |
| 48 | 0.000% | 4.182% | PASS | true | true |

Pick: 12 hours. Cost of the longer phase: the next window waits 12 hours and a commit's deposit (52.5 shares per 1,000-share commit) is held through it.
The pick at the other retry intervals: 5 min: 12 h; 60 min: 12 h.
Agents' settings (T-49, smallest resend count then smallest margin that passes at every drop probability and fee): 1 resend(s), 3-block margin.
Gate objects: T-26 [{"entryFeeRate":"0.0001","outageHours":6,"revealHours":12},{"entryFeeRate":"0.0002","outageHours":6,"revealHours":12}]; T-49 [{"entryFeeRate":"0.0001","revealHours":12,"marginBlocks":3,"resends":1},{"entryFeeRate":"0.0002","revealHours":12,"marginBlocks":3,"resends":1}]. Gate cells judged: 8, 0 not PASS.

## maxWindows (OQ-3)

Run at phi 0.0001.

| T | T-1 | T-2 at the safe depth | T-3 at the safe depth | T-5 | T-42 | safe depth / B_1 (10-point drag, window 1) |
| --- | --- | --- | --- | --- | --- | --- |
| 3 | 585 cells, 0 not passing | 222 cells, 0 not passing | 222 cells, 0 not passing | 36 cells, 0 not passing | 6 cells, 0 not passing | 5.327% |
| 6 | 585 cells, 0 not passing | 444 cells, 0 not passing | 444 cells, 0 not passing | 120 cells, 0 not passing | 6 cells, 0 not passing | 2.816% |
| 12 | 585 cells, 0 not passing | 888 cells, 0 not passing | 888 cells, 0 not passing | 300 cells, 0 not passing | 6 cells, 0 not passing | 1.560% |
| 18 | 585 cells, 0 not passing | 1332 cells, 0 not passing | 1332 cells, 0 not passing | 480 cells, 0 not passing | 60 cells, 0 not passing | 1.142% |
| 24 | 585 cells, 0 not passing | 1776 cells, 0 not passing | 1776 cells, 0 not passing | 660 cells, 0 not passing | 60 cells, 0 not passing | 0.932% |

## minAllowanceStepBps (OQ-3)

phi 0.0001, B_1 = 100 shares, 10-point drag, window 1.

| step (bps) | safe depth (shares) | safe depth / B_1 | T-2 | T-3 |
| --- | --- | --- | --- | --- |
| 0 | 0.3044 | 0.304% | 4 cells, 0 not passing | 4 cells, 0 not passing |
| 10 | 0.3195 | 0.319% | 4 cells, 0 not passing | 4 cells, 0 not passing |
| 50 | 0.3798 | 0.380% | 4 cells, 0 not passing | 4 cells, 0 not passing |
| 100 | 0.4551 | 0.455% | 4 cells, 0 not passing | 4 cells, 0 not passing |
| 250 | 0.6811 | 0.681% | 4 cells, 0 not passing | 4 cells, 0 not passing |
| 500 | 1.0578 | 1.058% | 4 cells, 0 not passing | 4 cells, 0 not passing |
| 1000 | 1.8113 | 1.811% | 4 cells, 0 not passing | 4 cells, 0 not passing |

## minAllowance and maxFundingLead (OQ-25 (c)), T-44, a proposal that needs the user's approval

The rule's floor: 1000 shares (the registration multiple x the registration fee); the flow of the rule is 100 markets a day.

| minAllowance | lead (days) | markets a day | capital to squat (shares) | capital-days | blocked (s) |
| --- | --- | --- | --- | --- | --- |
| 10 | 1 | 10 | 25.0000000000000002 | 75.0000000000000006 | 259200 |
| 10 | 1 | 100 | 250.000000000000002 | 750.000000000000006 | 259200 |
| 10 | 1 | 1000 | 2500.00000000000002 | 7500.00000000000006 | 259200 |
| 10 | 7 | 10 | 25.0000000000000002 | 225.0000000000000018 | 777600 |
| 10 | 7 | 100 | 250.000000000000002 | 2250.000000000000018 | 777600 |
| 10 | 7 | 1000 | 2500.00000000000002 | 22500.00000000000018 | 777600 |
| 10 | 30 | 10 | 25.0000000000000002 | 800.0000000000000064 | 2764800 |
| 10 | 30 | 100 | 250.000000000000002 | 8000.000000000000064 | 2764800 |
| 10 | 30 | 1000 | 2500.00000000000002 | 80000.00000000000064 | 2764800 |
| 10 | 90 | 10 | 25.0000000000000002 | 2300.0000000000000184 | 7948800 |
| 10 | 90 | 100 | 250.000000000000002 | 23000.000000000000184 | 7948800 |
| 10 | 90 | 1000 | 2500.00000000000002 | 230000.00000000000184 | 7948800 |
| 100 | 1 | 10 | 250.000000000000002 | 750.000000000000006 | 259200 |
| 100 | 1 | 100 | 2500.00000000000002 | 7500.00000000000006 | 259200 |
| 100 | 1 | 1000 | 25000.0000000000002 | 75000.0000000000006 | 259200 |
| 100 | 7 | 10 | 250.000000000000002 | 2250.000000000000018 | 777600 |
| 100 | 7 | 100 | 2500.00000000000002 | 22500.00000000000018 | 777600 |
| 100 | 7 | 1000 | 25000.0000000000002 | 225000.0000000000018 | 777600 |
| 100 | 30 | 10 | 250.000000000000002 | 8000.000000000000064 | 2764800 |
| 100 | 30 | 100 | 2500.00000000000002 | 80000.00000000000064 | 2764800 |
| 100 | 30 | 1000 | 25000.0000000000002 | 800000.0000000000064 | 2764800 |
| 100 | 90 | 10 | 250.000000000000002 | 23000.000000000000184 | 7948800 |
| 100 | 90 | 100 | 2500.00000000000002 | 230000.00000000000184 | 7948800 |
| 100 | 90 | 1000 | 25000.0000000000002 | 2300000.0000000000184 | 7948800 |
| 1000 | 1 | 10 | 2500.00000000000002 | 7500.00000000000006 | 259200 |
| 1000 | 1 | 100 | 25000.0000000000002 | 75000.0000000000006 | 259200 |
| 1000 | 1 | 1000 | 250000.000000000002 | 750000.000000000006 | 259200 |
| 1000 | 7 | 10 | 2500.00000000000002 | 22500.00000000000018 | 777600 |
| 1000 | 7 | 100 | 25000.0000000000002 | 225000.0000000000018 | 777600 |
| 1000 | 7 | 1000 | 250000.000000000002 | 2250000.000000000018 | 777600 |
| 1000 | 30 | 10 | 2500.00000000000002 | 80000.00000000000064 | 2764800 |
| 1000 | 30 | 100 | 25000.0000000000002 | 800000.0000000000064 | 2764800 |
| 1000 | 30 | 1000 | 250000.000000000002 | 8000000.000000000064 | 2764800 |
| 1000 | 90 | 10 | 2500.00000000000002 | 230000.00000000000184 | 7948800 |
| 1000 | 90 | 100 | 25000.0000000000002 | 2300000.0000000000184 | 7948800 |
| 1000 | 90 | 1000 | 250000.000000000002 | 23000000.000000000184 | 7948800 |
| 10000 | 1 | 10 | 25000.0000000000002 | 75000.0000000000006 | 259200 |
| 10000 | 1 | 100 | 250000.000000000002 | 750000.000000000006 | 259200 |
| 10000 | 1 | 1000 | 2500000.00000000002 | 7500000.00000000006 | 259200 |
| 10000 | 7 | 10 | 25000.0000000000002 | 225000.0000000000018 | 777600 |
| 10000 | 7 | 100 | 250000.000000000002 | 2250000.000000000018 | 777600 |
| 10000 | 7 | 1000 | 2500000.00000000002 | 22500000.00000000018 | 777600 |
| 10000 | 30 | 10 | 25000.0000000000002 | 800000.0000000000064 | 2764800 |
| 10000 | 30 | 100 | 250000.000000000002 | 8000000.000000000064 | 2764800 |
| 10000 | 30 | 1000 | 2500000.00000000002 | 80000000.00000000064 | 2764800 |
| 10000 | 90 | 10 | 25000.0000000000002 | 2300000.0000000000184 | 7948800 |
| 10000 | 90 | 100 | 250000.000000000002 | 23000000.000000000184 | 7948800 |
| 10000 | 90 | 1000 | 2500000.00000000002 | 230000000.00000000184 | 7948800 |

## minEscrowAdd (OQ-4 (c)), T-45, a proposal that needs the user's approval

| shape | minEscrowAdd | conflicted jurors | locked (shares) |
| --- | --- | --- | --- |
| equal | 1 | 81 | 81 |
| equal | 10 | 81 | 810 |
| equal | 100 | 81 | 8100 |
| zipf | 1 | 36 | 36 |
| zipf | 10 | 36 | 360 |
| zipf | 100 | 36 | 3600 |
| oneHolder30 | 1 | 72 | 72 |
| oneHolder30 | 10 | 72 | 720 |
| oneHolder30 | 100 | 72 | 7200 |

## minCommitDeposit (OQ-26 (b)), T-48, a proposal that needs the user's approval

| deposit | cost per forced call (shares) | multiple of a call's cost |
| --- | --- | --- |
| 0 | 0.000000000000000002 | 0.0000000000000002 |
| 0.01 | 0.010000000000000001 | 1.0000000000000001 |
| 0.1 | 0.100000000000000001 | 10.0000000000000001 |
| 1 | 1.000000000000000001 | 100.0000000000000001 |
| 10 | 10.000000000000000001 | 1000.0000000000000001 |

Settlement blocked in any cell: 0 of 30. The upper limit is not evaluated: the upper limit is a fraction of the smallest supported honest request's deposit, and no source fixes a smallest supported request.

## Credit parameters (OQ-10): curves only

The bucket boundary is not set: the long and short bucket boundary needs the first experiment's horizons (record 12.11) and is not set here.

| identities | alpha | n_min | min filled | qualified | cost per identity | group size | questions needed |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 0.01 | 10 | 0 | 1 | 10.00000000000000001 | 1 | 10 |
| 1 | 0.01 | 10 | 1 | 1 | 10.002 | 1 | 10 |
| 1 | 0.01 | 10 | 10 | 1 | 10.02 | 1 | 10 |
| 1 | 0.01 | 10 | 100 | 1 | 10.2 | 1 | 10 |
| 1 | 0.01 | 50 | 0 | 1 | 10.00000000000000005 | 1 | 50 |
| 1 | 0.01 | 50 | 1 | 1 | 10.01 | 1 | 50 |
| 1 | 0.01 | 50 | 10 | 1 | 10.1 | 1 | 50 |
| 1 | 0.01 | 50 | 100 | 1 | 11 | 1 | 50 |
| 1 | 0.01 | 200 | 0 | 1 | 10.0000000000000002 | 1 | 200 |
| 1 | 0.01 | 200 | 1 | 1 | 10.04 | 1 | 200 |
| 1 | 0.01 | 200 | 10 | 1 | 10.4 | 1 | 200 |
| 1 | 0.01 | 200 | 100 | 1 | 14 | 1 | 200 |
| 1 | 0.01 | 1600 | 0 | 1 | 10.0000000000000016 | 1 | 1600 |
| 1 | 0.01 | 1600 | 1 | 1 | 10.32 | 1 | 1600 |
| 1 | 0.01 | 1600 | 10 | 1 | 13.2 | 1 | 1600 |
| 1 | 0.01 | 1600 | 100 | 1 | 42 | 1 | 1600 |
| 1 | 0.05 | 10 | 0 | 1 | 10.00000000000000001 | 1 | 10 |
| 1 | 0.05 | 10 | 1 | 1 | 10.002 | 1 | 10 |
| 1 | 0.05 | 10 | 10 | 1 | 10.02 | 1 | 10 |
| 1 | 0.05 | 10 | 100 | 1 | 10.2 | 1 | 10 |
| 1 | 0.05 | 50 | 0 | 1 | 10.00000000000000005 | 1 | 50 |
| 1 | 0.05 | 50 | 1 | 1 | 10.01 | 1 | 50 |
| 1 | 0.05 | 50 | 10 | 1 | 10.1 | 1 | 50 |
| 1 | 0.05 | 50 | 100 | 1 | 11 | 1 | 50 |
| 1 | 0.05 | 200 | 0 | 1 | 10.0000000000000002 | 1 | 200 |
| 1 | 0.05 | 200 | 1 | 1 | 10.04 | 1 | 200 |
| 1 | 0.05 | 200 | 10 | 1 | 10.4 | 1 | 200 |
| 1 | 0.05 | 200 | 100 | 1 | 14 | 1 | 200 |
| 1 | 0.05 | 1600 | 0 | 1 | 10.0000000000000016 | 1 | 1600 |
| 1 | 0.05 | 1600 | 1 | 1 | 10.32 | 1 | 1600 |
| 1 | 0.05 | 1600 | 10 | 1 | 13.2 | 1 | 1600 |
| 1 | 0.05 | 1600 | 100 | 1 | 42 | 1 | 1600 |
| 1 | 0.1 | 10 | 0 | 1 | 10.00000000000000001 | 1 | 10 |
| 1 | 0.1 | 10 | 1 | 1 | 10.002 | 1 | 10 |
| 1 | 0.1 | 10 | 10 | 1 | 10.02 | 1 | 10 |
| 1 | 0.1 | 10 | 100 | 1 | 10.2 | 1 | 10 |
| 1 | 0.1 | 50 | 0 | 1 | 10.00000000000000005 | 1 | 50 |
| 1 | 0.1 | 50 | 1 | 1 | 10.01 | 1 | 50 |
| 1 | 0.1 | 50 | 10 | 1 | 10.1 | 1 | 50 |
| 1 | 0.1 | 50 | 100 | 1 | 11 | 1 | 50 |
| 1 | 0.1 | 200 | 0 | 1 | 10.0000000000000002 | 1 | 200 |
| 1 | 0.1 | 200 | 1 | 1 | 10.04 | 1 | 200 |
| 1 | 0.1 | 200 | 10 | 1 | 10.4 | 1 | 200 |
| 1 | 0.1 | 200 | 100 | 1 | 14 | 1 | 200 |
| 1 | 0.1 | 1600 | 0 | 1 | 10.0000000000000016 | 1 | 1600 |
| 1 | 0.1 | 1600 | 1 | 1 | 10.32 | 1 | 1600 |
| 1 | 0.1 | 1600 | 10 | 1 | 13.2 | 1 | 1600 |
| 1 | 0.1 | 1600 | 100 | 1 | 42 | 1 | 1600 |
| 10 | 0.01 | 10 | 0 | 10 | 10.00000000000000001 | 10 | 10 |
| 10 | 0.01 | 10 | 1 | 10 | 10.002 | 10 | 10 |
| 10 | 0.01 | 10 | 10 | 10 | 10.02 | 10 | 10 |
| 10 | 0.01 | 10 | 100 | 10 | 10.2 | 10 | 10 |
| 10 | 0.01 | 50 | 0 | 10 | 10.00000000000000005 | 10 | 50 |
| 10 | 0.01 | 50 | 1 | 10 | 10.01 | 10 | 50 |
| 10 | 0.01 | 50 | 10 | 10 | 10.1 | 10 | 50 |
| 10 | 0.01 | 50 | 100 | 10 | 11 | 10 | 50 |
| 10 | 0.01 | 200 | 0 | 10 | 10.0000000000000002 | 10 | 200 |
| 10 | 0.01 | 200 | 1 | 10 | 10.04 | 10 | 200 |
| 10 | 0.01 | 200 | 10 | 10 | 10.4 | 10 | 200 |
| 10 | 0.01 | 200 | 100 | 10 | 14 | 10 | 200 |
| 10 | 0.01 | 1600 | 0 | 10 | 10.0000000000000016 | 10 | 1600 |
| 10 | 0.01 | 1600 | 1 | 10 | 10.32 | 10 | 1600 |
| 10 | 0.01 | 1600 | 10 | 10 | 13.2 | 10 | 1600 |
| 10 | 0.01 | 1600 | 100 | 10 | 42 | 10 | 1600 |
| 10 | 0.05 | 10 | 0 | 10 | 10.00000000000000001 | 10 | 10 |
| 10 | 0.05 | 10 | 1 | 10 | 10.002 | 10 | 10 |
| 10 | 0.05 | 10 | 10 | 10 | 10.02 | 10 | 10 |
| 10 | 0.05 | 10 | 100 | 10 | 10.2 | 10 | 10 |
| 10 | 0.05 | 50 | 0 | 10 | 10.00000000000000005 | 10 | 50 |
| 10 | 0.05 | 50 | 1 | 10 | 10.01 | 10 | 50 |
| 10 | 0.05 | 50 | 10 | 10 | 10.1 | 10 | 50 |
| 10 | 0.05 | 50 | 100 | 10 | 11 | 10 | 50 |
| 10 | 0.05 | 200 | 0 | 10 | 10.0000000000000002 | 10 | 200 |
| 10 | 0.05 | 200 | 1 | 10 | 10.04 | 10 | 200 |
| 10 | 0.05 | 200 | 10 | 10 | 10.4 | 10 | 200 |
| 10 | 0.05 | 200 | 100 | 10 | 14 | 10 | 200 |
| 10 | 0.05 | 1600 | 0 | 10 | 10.0000000000000016 | 10 | 1600 |
| 10 | 0.05 | 1600 | 1 | 10 | 10.32 | 10 | 1600 |
| 10 | 0.05 | 1600 | 10 | 10 | 13.2 | 10 | 1600 |
| 10 | 0.05 | 1600 | 100 | 10 | 42 | 10 | 1600 |
| 10 | 0.1 | 10 | 0 | 10 | 10.00000000000000001 | 10 | 10 |
| 10 | 0.1 | 10 | 1 | 10 | 10.002 | 10 | 10 |
| 10 | 0.1 | 10 | 10 | 10 | 10.02 | 10 | 10 |
| 10 | 0.1 | 10 | 100 | 10 | 10.2 | 10 | 10 |
| 10 | 0.1 | 50 | 0 | 10 | 10.00000000000000005 | 10 | 50 |
| 10 | 0.1 | 50 | 1 | 10 | 10.01 | 10 | 50 |
| 10 | 0.1 | 50 | 10 | 10 | 10.1 | 10 | 50 |
| 10 | 0.1 | 50 | 100 | 10 | 11 | 10 | 50 |
| 10 | 0.1 | 200 | 0 | 10 | 10.0000000000000002 | 10 | 200 |
| 10 | 0.1 | 200 | 1 | 10 | 10.04 | 10 | 200 |
| 10 | 0.1 | 200 | 10 | 10 | 10.4 | 10 | 200 |
| 10 | 0.1 | 200 | 100 | 10 | 14 | 10 | 200 |
| 10 | 0.1 | 1600 | 0 | 10 | 10.0000000000000016 | 10 | 1600 |
| 10 | 0.1 | 1600 | 1 | 10 | 10.32 | 10 | 1600 |
| 10 | 0.1 | 1600 | 10 | 10 | 13.2 | 10 | 1600 |
| 10 | 0.1 | 1600 | 100 | 10 | 42 | 10 | 1600 |
| 100 | 0.01 | 10 | 0 | 100 | 10.00000000000000001 | 100 | 10 |
| 100 | 0.01 | 10 | 1 | 100 | 10.002 | 100 | 10 |
| 100 | 0.01 | 10 | 10 | 100 | 10.02 | 100 | 10 |
| 100 | 0.01 | 10 | 100 | 100 | 10.2 | 10 | 100 |
| 100 | 0.01 | 50 | 0 | 100 | 10.00000000000000005 | 100 | 50 |
| 100 | 0.01 | 50 | 1 | 100 | 10.01 | 100 | 50 |
| 100 | 0.01 | 50 | 10 | 100 | 10.1 | 100 | 50 |
| 100 | 0.01 | 50 | 100 | 100 | 11 | 10 | 500 |
| 100 | 0.01 | 200 | 0 | 100 | 10.0000000000000002 | 100 | 200 |
| 100 | 0.01 | 200 | 1 | 100 | 10.04 | 100 | 200 |
| 100 | 0.01 | 200 | 10 | 100 | 10.4 | 100 | 200 |
| 100 | 0.01 | 200 | 100 | 100 | 14 | 10 | 2000 |
| 100 | 0.01 | 1600 | 0 | 100 | 10.0000000000000016 | 100 | 1600 |
| 100 | 0.01 | 1600 | 1 | 100 | 10.32 | 100 | 1600 |
| 100 | 0.01 | 1600 | 10 | 100 | 13.2 | 100 | 1600 |
| 100 | 0.01 | 1600 | 100 | 100 | 42 | 10 | 16000 |
| 100 | 0.05 | 10 | 0 | 100 | 10.00000000000000001 | 100 | 10 |
| 100 | 0.05 | 10 | 1 | 100 | 10.002 | 100 | 10 |
| 100 | 0.05 | 10 | 10 | 100 | 10.02 | 100 | 10 |
| 100 | 0.05 | 10 | 100 | 100 | 10.2 | 10 | 100 |
| 100 | 0.05 | 50 | 0 | 100 | 10.00000000000000005 | 100 | 50 |
| 100 | 0.05 | 50 | 1 | 100 | 10.01 | 100 | 50 |
| 100 | 0.05 | 50 | 10 | 100 | 10.1 | 100 | 50 |
| 100 | 0.05 | 50 | 100 | 100 | 11 | 10 | 500 |
| 100 | 0.05 | 200 | 0 | 100 | 10.0000000000000002 | 100 | 200 |
| 100 | 0.05 | 200 | 1 | 100 | 10.04 | 100 | 200 |
| 100 | 0.05 | 200 | 10 | 100 | 10.4 | 100 | 200 |
| 100 | 0.05 | 200 | 100 | 100 | 14 | 10 | 2000 |
| 100 | 0.05 | 1600 | 0 | 100 | 10.0000000000000016 | 100 | 1600 |
| 100 | 0.05 | 1600 | 1 | 100 | 10.32 | 100 | 1600 |
| 100 | 0.05 | 1600 | 10 | 100 | 13.2 | 100 | 1600 |
| 100 | 0.05 | 1600 | 100 | 100 | 42 | 10 | 16000 |
| 100 | 0.1 | 10 | 0 | 100 | 10.00000000000000001 | 100 | 10 |
| 100 | 0.1 | 10 | 1 | 100 | 10.002 | 100 | 10 |
| 100 | 0.1 | 10 | 10 | 100 | 10.02 | 100 | 10 |
| 100 | 0.1 | 10 | 100 | 100 | 10.2 | 10 | 100 |
| 100 | 0.1 | 50 | 0 | 100 | 10.00000000000000005 | 100 | 50 |
| 100 | 0.1 | 50 | 1 | 100 | 10.01 | 100 | 50 |
| 100 | 0.1 | 50 | 10 | 100 | 10.1 | 100 | 50 |
| 100 | 0.1 | 50 | 100 | 100 | 11 | 10 | 500 |
| 100 | 0.1 | 200 | 0 | 100 | 10.0000000000000002 | 100 | 200 |
| 100 | 0.1 | 200 | 1 | 100 | 10.04 | 100 | 200 |
| 100 | 0.1 | 200 | 10 | 100 | 10.4 | 100 | 200 |
| 100 | 0.1 | 200 | 100 | 100 | 14 | 10 | 2000 |
| 100 | 0.1 | 1600 | 0 | 100 | 10.0000000000000016 | 100 | 1600 |
| 100 | 0.1 | 1600 | 1 | 100 | 10.32 | 100 | 1600 |
| 100 | 0.1 | 1600 | 10 | 100 | 13.2 | 100 | 1600 |
| 100 | 0.1 | 1600 | 100 | 100 | 42 | 10 | 16000 |
| 1000 | 0.01 | 10 | 0 | 1000 | 10.00000000000000001 | 1000 | 10 |
| 1000 | 0.01 | 10 | 1 | 1000 | 10.002 | 1000 | 10 |
| 1000 | 0.01 | 10 | 10 | 1000 | 10.02 | 100 | 100 |
| 1000 | 0.01 | 10 | 100 | 1000 | 10.2 | 10 | 1000 |
| 1000 | 0.01 | 50 | 0 | 1000 | 10.00000000000000005 | 1000 | 50 |
| 1000 | 0.01 | 50 | 1 | 1000 | 10.01 | 1000 | 50 |
| 1000 | 0.01 | 50 | 10 | 1000 | 10.1 | 100 | 500 |
| 1000 | 0.01 | 50 | 100 | 1000 | 11 | 10 | 5000 |
| 1000 | 0.01 | 200 | 0 | 1000 | 10.0000000000000002 | 1000 | 200 |
| 1000 | 0.01 | 200 | 1 | 1000 | 10.04 | 1000 | 200 |
| 1000 | 0.01 | 200 | 10 | 1000 | 10.4 | 100 | 2000 |
| 1000 | 0.01 | 200 | 100 | 1000 | 14 | 10 | 20000 |
| 1000 | 0.01 | 1600 | 0 | 1000 | 10.0000000000000016 | 1000 | 1600 |
| 1000 | 0.01 | 1600 | 1 | 1000 | 10.32 | 1000 | 1600 |
| 1000 | 0.01 | 1600 | 10 | 1000 | 13.2 | 100 | 16000 |
| 1000 | 0.01 | 1600 | 100 | 1000 | 42 | 10 | 160000 |
| 1000 | 0.05 | 10 | 0 | 1000 | 10.00000000000000001 | 1000 | 10 |
| 1000 | 0.05 | 10 | 1 | 1000 | 10.002 | 1000 | 10 |
| 1000 | 0.05 | 10 | 10 | 1000 | 10.02 | 100 | 100 |
| 1000 | 0.05 | 10 | 100 | 1000 | 10.2 | 10 | 1000 |
| 1000 | 0.05 | 50 | 0 | 1000 | 10.00000000000000005 | 1000 | 50 |
| 1000 | 0.05 | 50 | 1 | 1000 | 10.01 | 1000 | 50 |
| 1000 | 0.05 | 50 | 10 | 1000 | 10.1 | 100 | 500 |
| 1000 | 0.05 | 50 | 100 | 1000 | 11 | 10 | 5000 |
| 1000 | 0.05 | 200 | 0 | 1000 | 10.0000000000000002 | 1000 | 200 |
| 1000 | 0.05 | 200 | 1 | 1000 | 10.04 | 1000 | 200 |
| 1000 | 0.05 | 200 | 10 | 1000 | 10.4 | 100 | 2000 |
| 1000 | 0.05 | 200 | 100 | 1000 | 14 | 10 | 20000 |
| 1000 | 0.05 | 1600 | 0 | 1000 | 10.0000000000000016 | 1000 | 1600 |
| 1000 | 0.05 | 1600 | 1 | 1000 | 10.32 | 1000 | 1600 |
| 1000 | 0.05 | 1600 | 10 | 1000 | 13.2 | 100 | 16000 |
| 1000 | 0.05 | 1600 | 100 | 1000 | 42 | 10 | 160000 |
| 1000 | 0.1 | 10 | 0 | 1000 | 10.00000000000000001 | 1000 | 10 |
| 1000 | 0.1 | 10 | 1 | 1000 | 10.002 | 1000 | 10 |
| 1000 | 0.1 | 10 | 10 | 1000 | 10.02 | 100 | 100 |
| 1000 | 0.1 | 10 | 100 | 1000 | 10.2 | 10 | 1000 |
| 1000 | 0.1 | 50 | 0 | 1000 | 10.00000000000000005 | 1000 | 50 |
| 1000 | 0.1 | 50 | 1 | 1000 | 10.01 | 1000 | 50 |
| 1000 | 0.1 | 50 | 10 | 1000 | 10.1 | 100 | 500 |
| 1000 | 0.1 | 50 | 100 | 1000 | 11 | 10 | 5000 |
| 1000 | 0.1 | 200 | 0 | 1000 | 10.0000000000000002 | 1000 | 200 |
| 1000 | 0.1 | 200 | 1 | 1000 | 10.04 | 1000 | 200 |
| 1000 | 0.1 | 200 | 10 | 1000 | 10.4 | 100 | 2000 |
| 1000 | 0.1 | 200 | 100 | 1000 | 14 | 10 | 20000 |
| 1000 | 0.1 | 1600 | 0 | 1000 | 10.0000000000000016 | 1000 | 1600 |
| 1000 | 0.1 | 1600 | 1 | 1000 | 10.32 | 1000 | 1600 |
| 1000 | 0.1 | 1600 | 10 | 1000 | 13.2 | 100 | 16000 |
| 1000 | 0.1 | 1600 | 100 | 1000 | 42 | 10 | 160000 |

| honest | n_min | min filled | sybils to capture the median | share | cost |
| --- | --- | --- | --- | --- | --- |
| 3 | 10 | 0 | 4 | 0.5714 | 40.00000000000000004 |
| 3 | 10 | 1 | 4 | 0.5714 | 40.008 |
| 3 | 10 | 10 | 4 | 0.5714 | 40.08 |
| 3 | 10 | 100 | 4 | 0.5714 | 40.8 |
| 3 | 50 | 0 | 4 | 0.5714 | 40.0000000000000002 |
| 3 | 50 | 1 | 4 | 0.5714 | 40.04 |
| 3 | 50 | 10 | 4 | 0.5714 | 40.4 |
| 3 | 50 | 100 | 4 | 0.5714 | 44 |
| 3 | 200 | 0 | 4 | 0.5714 | 40.0000000000000008 |
| 3 | 200 | 1 | 4 | 0.5714 | 40.16 |
| 3 | 200 | 10 | 4 | 0.5714 | 41.6 |
| 3 | 200 | 100 | 4 | 0.5714 | 56 |
| 3 | 1600 | 0 | 4 | 0.5714 | 40.0000000000000064 |
| 3 | 1600 | 1 | 4 | 0.5714 | 41.28 |
| 3 | 1600 | 10 | 4 | 0.5714 | 52.8 |
| 3 | 1600 | 100 | 4 | 0.5714 | 168 |
| 10 | 10 | 0 | 11 | 0.5238 | 110.00000000000000011 |
| 10 | 10 | 1 | 11 | 0.5238 | 110.022 |
| 10 | 10 | 10 | 11 | 0.5238 | 110.22 |
| 10 | 10 | 100 | 11 | 0.5238 | 112.2 |
| 10 | 50 | 0 | 11 | 0.5238 | 110.00000000000000055 |
| 10 | 50 | 1 | 11 | 0.5238 | 110.11 |
| 10 | 50 | 10 | 11 | 0.5238 | 111.1 |
| 10 | 50 | 100 | 11 | 0.5238 | 121 |
| 10 | 200 | 0 | 11 | 0.5238 | 110.0000000000000022 |
| 10 | 200 | 1 | 11 | 0.5238 | 110.44 |
| 10 | 200 | 10 | 11 | 0.5238 | 114.4 |
| 10 | 200 | 100 | 11 | 0.5238 | 154 |
| 10 | 1600 | 0 | 11 | 0.5238 | 110.0000000000000176 |
| 10 | 1600 | 1 | 11 | 0.5238 | 113.52 |
| 10 | 1600 | 10 | 11 | 0.5238 | 145.2 |
| 10 | 1600 | 100 | 11 | 0.5238 | 462 |
| 100 | 10 | 0 | 101 | 0.5025 | 1010.00000000000000101 |
| 100 | 10 | 1 | 101 | 0.5025 | 1010.202 |
| 100 | 10 | 10 | 101 | 0.5025 | 1012.02 |
| 100 | 10 | 100 | 101 | 0.5025 | 1030.2 |
| 100 | 50 | 0 | 101 | 0.5025 | 1010.00000000000000505 |
| 100 | 50 | 1 | 101 | 0.5025 | 1011.01 |
| 100 | 50 | 10 | 101 | 0.5025 | 1020.1 |
| 100 | 50 | 100 | 101 | 0.5025 | 1111 |
| 100 | 200 | 0 | 101 | 0.5025 | 1010.0000000000000202 |
| 100 | 200 | 1 | 101 | 0.5025 | 1014.04 |
| 100 | 200 | 10 | 101 | 0.5025 | 1050.4 |
| 100 | 200 | 100 | 101 | 0.5025 | 1414 |
| 100 | 1600 | 0 | 101 | 0.5025 | 1010.0000000000001616 |
| 100 | 1600 | 1 | 101 | 0.5025 | 1042.32 |
| 100 | 1600 | 10 | 101 | 0.5025 | 1333.2 |
| 100 | 1600 | 100 | 101 | 0.5025 | 4242 |
