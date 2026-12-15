---
criteriaSha256: a12cb3f72f94a7f436be34f8ceebca44b64e08d60f40b30a55faf256fea2bcc8
amendmentsSha256: 49c2b2ced330f0e529d1659e0406070444b14fbd417cc3f9c31ec3c86c100f7e
mode: full
seed: 1
---

## OQ-14 (settling a market that is mostly bounty), T-30

| basis | maxPayout | bounty | base | bond | swing | swing - bond | tau | verdict | bond share needed (bps) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| maxPayout | 1 | 1000 | 1 | 0.05 | 800 | 799.95 | 0.010000 | MEASURED-AND-REPORTED | 8000000 |
| maxPayout | 1 | 10000 | 1 | 0.05 | 8000 | 7999.95 | 0.100000 | MEASURED-AND-REPORTED | 80000000 |
| maxPayout | 1 | 100000 | 1 | 0.05 | 80000 | 79999.95 | 1.000000 | MEASURED-AND-REPORTED | 800000000 |
| maxPayout | 10 | 1000 | 10 | 0.5 | 800 | 799.5 | 0.010000 | MEASURED-AND-REPORTED | 800000 |
| maxPayout | 10 | 10000 | 10 | 0.5 | 8000 | 7999.5 | 0.100000 | MEASURED-AND-REPORTED | 8000000 |
| maxPayout | 10 | 100000 | 10 | 0.5 | 80000 | 79999.5 | 1.000000 | MEASURED-AND-REPORTED | 80000000 |
| maxPayout | 100 | 1000 | 100 | 5 | 800 | 795 | 0.010000 | MEASURED-AND-REPORTED | 80000 |
| maxPayout | 100 | 10000 | 100 | 5 | 8000 | 7995 | 0.100000 | MEASURED-AND-REPORTED | 800000 |
| maxPayout | 100 | 100000 | 100 | 5 | 80000 | 79995 | 1.000000 | MEASURED-AND-REPORTED | 8000000 |
| maxPayout | 1000 | 1000 | 1000 | 50 | 800 | 750 | 0.010000 | MEASURED-AND-REPORTED | 8000 |
| maxPayout | 1000 | 10000 | 1000 | 50 | 8000 | 7950 | 0.100000 | MEASURED-AND-REPORTED | 80000 |
| maxPayout | 1000 | 100000 | 1000 | 50 | 80000 | 79950 | 1.000000 | MEASURED-AND-REPORTED | 800000 |
| boundShares | 1 | 1000 | 801 | 40.05 | 800 | 759.95 | 0.010000 | FAIL | 9988 |
| boundShares | 1 | 10000 | 8001 | 400.05 | 8000 | 7599.95 | 0.100000 | FAIL | 9999 |
| boundShares | 1 | 100000 | 80001 | 4000.05 | 80000 | 75999.95 | 1.000000 | FAIL | 10000 |
| boundShares | 10 | 1000 | 810 | 40.5 | 800 | 759.5 | 0.010000 | FAIL | 9877 |
| boundShares | 10 | 10000 | 8010 | 400.5 | 8000 | 7599.5 | 0.100000 | FAIL | 9988 |
| boundShares | 10 | 100000 | 80010 | 4000.5 | 80000 | 75999.5 | 1.000000 | FAIL | 9999 |
| boundShares | 100 | 1000 | 900 | 45 | 800 | 755 | 0.010000 | FAIL | 8889 |
| boundShares | 100 | 10000 | 8100 | 405 | 8000 | 7595 | 0.100000 | FAIL | 9877 |
| boundShares | 100 | 100000 | 80100 | 4005 | 80000 | 75995 | 1.000000 | FAIL | 9988 |
| boundShares | 1000 | 1000 | 1800 | 90 | 800 | 710 | 0.010000 | FAIL | 4445 |
| boundShares | 1000 | 10000 | 9000 | 450 | 8000 | 7550 | 0.100000 | FAIL | 8889 |
| boundShares | 1000 | 100000 | 81000 | 4050 | 80000 | 75950 | 1.000000 | FAIL | 9877 |

(b) holds everywhere: no. (a) exceeds tau somewhere: yes. (b) confirmed: no.
The bond share that would be enough under (b) at every cell of the grid: 10000 bps of boundShares (swing divided by boundShares, rounded up); the model confirms it, and one basis point less is not enough in 12 of 12 cells.

| maxPayout | bounty | bps | bond | swing - bond | verdict | one bps less | swing - bond | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1000 | 9988 | 800.0388 | -0.0388 | PASS | 9987 | 0.0413 | FAIL |
| 1 | 10000 | 9999 | 8000.1999 | -0.1999 | PASS | 9998 | 0.6002 | FAIL |
| 1 | 100000 | 10000 | 80001 | -1 | PASS | 9999 | 7.0001 | FAIL |
| 10 | 1000 | 9877 | 800.037 | -0.037 | PASS | 9876 | 0.044 | FAIL |
| 10 | 10000 | 9988 | 8000.388 | -0.388 | PASS | 9987 | 0.413 | FAIL |
| 10 | 100000 | 9999 | 80001.999 | -1.999 | PASS | 9998 | 6.002 | FAIL |
| 100 | 1000 | 8889 | 800.01 | -0.01 | PASS | 8888 | 0.08 | FAIL |
| 100 | 10000 | 9877 | 8000.37 | -0.37 | PASS | 9876 | 0.44 | FAIL |
| 100 | 100000 | 9988 | 80003.88 | -3.88 | PASS | 9987 | 4.13 | FAIL |
| 1000 | 1000 | 4445 | 800.1 | -0.1 | PASS | 4444 | 0.08 | FAIL |
| 1000 | 10000 | 8889 | 8000.1 | -0.1 | PASS | 8888 | 0.8 | FAIL |
| 1000 | 100000 | 9877 | 80003.7 | -3.7 | PASS | 9876 | 4.4 | FAIL |

## OQ-15 (stalling into INVALID), T-13b, T-29, T-45, T-46

The value of INVALID to each party (shares):

| party | outcome | baseline | value |
| --- | --- | --- | --- |
| sponsor | YES | 0.1 | 428.888609154929577463 |
| forecasters | YES | 0.1 | 0 |
| sponsor | NO | 0.1 | 16.538609154929577463 |
| forecasters | NO | 0.1 | 214.75 |
| sponsor | YES | 0.3 | 280.771475281071923609 |
| forecasters | YES | 0.3 | 0 |
| sponsor | NO | 0.3 | 5.296475281071923609 |
| forecasters | NO | 0.3 | 291.625 |
| sponsor | YES | 0.5 | 121.848779569070904644 |
| forecasters | YES | 0.5 | 0 |
| sponsor | NO | 0.5 | 2.373779569070904644 |
| forecasters | NO | 0.5 | 207.625 |
| sponsor | YES | 0.7 | 25.269919422449930134 |
| forecasters | YES | 0.7 | 65.625 |
| sponsor | NO | 0.7 | 13.794919422449930134 |
| forecasters | NO | 0.7 | 220 |

The stall rate of each path by bond size (the share of the population for which the stall pays), cartel share and rule set:

| path | rules | cartel share | possible | reached by the bond | rate at the smallest bond | rate at the largest bond | price at today's bond |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T-13b | today |  | yes | no | 1.0000 | 1.0000 | 0 |
| T-45/addEscrow | today |  | yes | yes | 0.6875 | 0.0000 | 50 |
| T-45/dustCommit | today |  | yes | yes | 0.0000 | 0.0000 | 860.000000000000000081 |
| T-46 | today | 10 | no | no | 0.0000 | 0.0000 | 1000000 |
| T-46 | today | 20 | no | no | 0.0000 | 0.0000 | 2000000 |
| T-46 | today | 30 | no | no | 0.0000 | 0.0000 | 3000000 |
| T-46 | today | 40 | no | no | 0.0000 | 0.0000 | 4000000 |
| T-46 | today | 50 | yes | yes | 0.6875 | 0.0000 | 50 |
| T-46 | today | 60 | yes | yes | 0.6875 | 0.0000 | 50 |
| T-13b | oq29e |  | yes | no | 1.0000 | 1.0000 | 0 |
| T-45/addEscrow | oq29e |  | yes | yes | 0.6875 | 0.0000 | 50 |
| T-45/dustCommit | oq29e |  | yes | yes | 0.0000 | 0.0000 | 860.000000000000000081 |
| T-46 | oq29e | 10 | no | no | 0.0000 | 0.0000 | 1000000 |
| T-46 | oq29e | 20 | no | no | 0.0000 | 0.0000 | 2000000 |
| T-46 | oq29e | 30 | no | no | 0.0000 | 0.0000 | 3000000 |
| T-46 | oq29e | 40 | no | no | 0.0000 | 0.0000 | 4000000 |
| T-46 | oq29e | 50 | yes | yes | 0.6875 | 0.0000 | 50 |
| T-46 | oq29e | 60 | yes | yes | 0.0000 | 0.0000 | 20000050 |

Larger bonds lower the stall rate of the paths they reach: yes.
- Open at the largest bond: T-13b (today, oq29e), rate 1.0000, price 0 shares.

T-13b's trade channel (the rain cell; a sponsor that forces INVALID also buys the side priced under one half and holds it to INVALID):

| outcome | trade asked | shares bought | saving | trade gain | profit | disclosed | gap | verdict | within one maker's depth |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| YES | 0 | 0 | 275.475 | 0 | 275.475 | 275.475 | 0 | MATCHES-DISCLOSURE | yes |
| YES | 14 | 14 | 275.475 | 1.2733 | 276.7483 | 275.475 | 1.2733 | MATCHES-DISCLOSURE | yes |
| YES | 136 | 136 | 275.475 | 12.3692 | 287.8442 | 275.475 | 12.3692 | BORDERLINE | no |
| YES | 1000 | 1000 | 275.475 | 90.95 | 366.425 | 275.475 | 90.95 | FAIL | no |
| YES | 10000 | 10000 | 275.475 | 909.5 | 1184.975 | 275.475 | 909.5 | FAIL | no |
| YES | maker-limit | 58.235022331741875866 | 275.475 | 5.296475281071923609 | 280.771475281071923609 | 275.475 | 5.296475281071923609 | BORDERLINE | yes |
| NO | 0 | 0 | 0 | 0 | 0 | 0 | 0 | MATCHES-DISCLOSURE | yes |
| NO | 14 | 14 | 0 | 1.2733 | 1.2733 | 0 | 1.2733 | FAIL | yes |
| NO | 136 | 136 | 0 | 12.3692 | 12.3692 | 0 | 12.3692 | FAIL | no |
| NO | 1000 | 1000 | 0 | 90.95 | 90.95 | 0 | 90.95 | FAIL | no |
| NO | 10000 | 10000 | 0 | 909.5 | 909.5 | 0 | 909.5 | FAIL | no |
| NO | maker-limit | 58.235022331741875866 | 0 | 5.296475281071923609 | 5.296475281071923609 | 0 | 5.296475281071923609 | FAIL | yes |

OQ-15 disclosure gap: the disclosed saving covers the bounty channel only; a cell above it is BORDERLINE or FAIL, so the disclosure understates what a sponsor that controls the source can make.

## OQ-16 (tying up bound capacity), T-20

| identities | cap_t | uncapped | peak counted | violations | attacker net | cost | cost per unit blocked | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 40000 | 80000 | 40000 | 0 | -8 | 18 | 0.00045 | PASS |
| 2 | 40000 | 160000 | 40000 | 0 | -16 | 36 | 0.0009 | PASS |
| 10 | 40000 | 800000 | 40000 | 0 | -80 | 180 | 0.0045 | PASS |
| 100 | 40000 | 8000000 | 40000 | 0 | -800 | 1800 | 0.045 | PASS |
| 1000 | 40000 | 80000000 | 40000 | 0 | -8000 | 18000 | 0.45 | PASS |

cap_t 40000 against 80000 per identity under rule 11 as written. (b) confirmed: yes.

## OQ-19 (reveal phase against outages), T-26, T-49

forecastRevealSeconds = 43200 (12 hours), agents' settings 1 resend(s), 3-block margin; picked by part B's rule at the entry fees 0.0001, 0.0002, agents' retry every 15 minutes.

Honest forfeits by outage length and reveal phase length at the entry fee 0.0001 (every fee of the picks is in the data):

| fee | outage (h) | phase (h) | honest miss rate | reference | forfeit per miss | expected forfeit | share of reward | curve verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0.0001 | 0.5 | 1 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 0.5 | 3 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 0.5 | 6 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 0.5 | 12 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 0.5 | 24 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 0.5 | 48 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 1 | 1 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 1 | 3 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 1 | 6 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 1 | 12 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 1 | 24 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 1 | 48 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 3 | 1 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 3 | 3 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 3 | 6 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 3 | 12 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 3 | 24 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 3 | 48 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 6 | 1 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 6 | 3 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 6 | 6 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 6 | 12 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 6 | 24 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 6 | 48 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 12 | 1 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 12 | 3 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 12 | 6 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 12 | 12 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 12 | 24 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 12 | 48 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 24 | 1 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 24 | 3 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 24 | 6 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 24 | 12 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 24 | 24 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 24 | 48 | 0.000000 | 0.043636 | 52.5 | 0 | 0.000000 | PASS |
| 0.0001 | 48 | 1 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 48 | 3 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 48 | 6 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 48 | 12 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 48 | 24 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |
| 0.0001 | 48 | 48 | 1.000000 | 0.043636 | 52.5 | 52.5 | 21.000000 | FAIL |

Gate cells judged: 8, 0 not passing.

## OQ-20 (selective reveal), T-21 with T-2

160 cells (identity counts, drags, news and B_1 of the grid); the 8 with the largest f:

| B_1 | drag | identities | news | published safe depth | depth at zero profit | f | literal ratio | amended | registered (literal) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 40000 | 4 | 2 | 10 | 3747.276688453159041176 | 8343.376678295802939009 | 0.449131908211840235 | 2.226517381010333459 | PASS | BORDERLINE |
| 1000 | 4 | 2 | 10 | 93.681917211328975686 | 208.584416957395073482 | 0.449131908211840234 | 2.226517381010333467 | PASS | BORDERLINE |
| 40000 | 4 | 3 | 10 | 3747.276688453159041176 | 9662.755048102336399208 | 0.387806238469129446 | 2.578607306441263028 | PASS | BORDERLINE |
| 1000 | 4 | 3 | 10 | 93.681917211328975686 | 241.56887620255840999 | 0.387806238469129445 | 2.578607306441263037 | PASS | BORDERLINE |
| 40000 | 4 | 4 | 10 | 3747.276688453159041176 | 10982.133417908869859408 | 0.341215731575649128 | 2.930697231872192596 | PASS | BORDERLINE |
| 1000 | 4 | 4 | 10 | 93.681917211328975686 | 274.553335447721746499 | 0.341215731575649126 | 2.930697231872192607 | PASS | BORDERLINE |
| 40000 | 4 | 5 | 10 | 3747.276688453159041176 | 11641.822602812136589536 | 0.321880586597152482 | 3.106742194587657381 | PASS | BORDERLINE |
| 1000 | 4 | 5 | 10 | 93.681917211328975686 | 291.04556507030341478 | 0.321880586597152481 | 3.106742194587657393 | PASS | BORDERLINE |

T-2's published safe depth: 93.681917211328975686. The largest f: 0.449131908211840235. (a) confirmed under the amended rule: yes.
Under the registered sentence, read literally, the ratio is above the limit in at least one cell and goes to the user; the amended direction (user decision of 2026-12-03) is the one that measures the option's value.

## OQ-24 (windows after the outcome is public), T-42

| shape | news before window | leak measured | leak bound | X | fraction of X | verdict |
| --- | --- | --- | --- | --- | --- | --- |
| rain | 3 | 48 | 48 | 490.000000000000006 | 0.0980 | MATCHES-DISCLOSURE |
| three | 1 | 250 | 394 | 250.000000000000006 | 1.0000 | MATCHES-DISCLOSURE |
| three | 2 | 96 | 144 | 250.000000000000006 | 0.3840 | MATCHES-DISCLOSURE |
| three | 3 | 48 | 48 | 250.000000000000006 | 0.1920 | MATCHES-DISCLOSURE |
| linear18 | 1 | 236.842105263157894736 | 1525.263157894736842104 | 236.842105263157928843 | 1.0000 | MATCHES-DISCLOSURE |
| linear18 | 2 | 143.157894736842105263 | 1288.421052631578947367 | 236.842105263157928843 | 0.6044 | MATCHES-DISCLOSURE |
| linear18 | 3 | 134.736842105263157894 | 1145.263157894736842104 | 236.842105263157928843 | 0.5689 | MATCHES-DISCLOSURE |
| linear18 | 4 | 126.315789473684210526 | 1010.526315789473684209 | 236.842105263157928843 | 0.5333 | MATCHES-DISCLOSURE |
| linear18 | 5 | 117.894736842105263157 | 884.210526315789473683 | 236.842105263157928843 | 0.4978 | MATCHES-DISCLOSURE |
| linear18 | 6 | 109.473684210526315789 | 766.315789473684210525 | 236.842105263157928843 | 0.4622 | MATCHES-DISCLOSURE |
| linear18 | 7 | 101.05263157894736842 | 656.842105263157894736 | 236.842105263157928843 | 0.4267 | MATCHES-DISCLOSURE |
| linear18 | 8 | 92.631578947368421052 | 555.789473684210526315 | 236.842105263157928843 | 0.3911 | MATCHES-DISCLOSURE |
| linear18 | 9 | 84.210526315789473684 | 463.157894736842105262 | 236.842105263157928843 | 0.3556 | MATCHES-DISCLOSURE |
| linear18 | 10 | 75.789473684210526315 | 378.947368421052631578 | 236.842105263157928843 | 0.3200 | MATCHES-DISCLOSURE |
| linear18 | 11 | 67.368421052631578947 | 303.157894736842105263 | 236.842105263157928843 | 0.2844 | MATCHES-DISCLOSURE |
| linear18 | 12 | 58.947368421052631578 | 235.789473684210526315 | 236.842105263157928843 | 0.2489 | MATCHES-DISCLOSURE |
| linear18 | 13 | 50.52631578947368421 | 176.842105263157894736 | 236.842105263157928843 | 0.2133 | MATCHES-DISCLOSURE |
| linear18 | 14 | 42.105263157894736842 | 126.315789473684210526 | 236.842105263157928843 | 0.1778 | MATCHES-DISCLOSURE |
| linear18 | 15 | 33.684210526315789473 | 84.210526315789473684 | 236.842105263157928843 | 0.1422 | MATCHES-DISCLOSURE |
| linear18 | 16 | 25.263157894736842105 | 50.52631578947368421 | 236.842105263157928843 | 0.1067 | MATCHES-DISCLOSURE |
| linear18 | 17 | 16.842105263157894736 | 25.263157894736842105 | 236.842105263157928843 | 0.0711 | MATCHES-DISCLOSURE |
| linear18 | 18 | 8.421052631578947368 | 8.421052631578947368 | 236.842105263157928843 | 0.0356 | MATCHES-DISCLOSURE |
| equal18 | 1 | 250 | 1609.999999999999999999 | 250.000000000000036 | 1.0000 | MATCHES-DISCLOSURE |
| equal18 | 2 | 151.111111111111111111 | 1359.999999999999999999 | 250.000000000000036 | 0.6044 | MATCHES-DISCLOSURE |
| equal18 | 3 | 142.222222222222222222 | 1208.888888888888888888 | 250.000000000000036 | 0.5689 | MATCHES-DISCLOSURE |
| equal18 | 4 | 133.333333333333333333 | 1066.666666666666666666 | 250.000000000000036 | 0.5333 | MATCHES-DISCLOSURE |
| equal18 | 5 | 124.444444444444444444 | 933.333333333333333332 | 250.000000000000036 | 0.4978 | MATCHES-DISCLOSURE |
| equal18 | 6 | 115.555555555555555555 | 808.888888888888888888 | 250.000000000000036 | 0.4622 | MATCHES-DISCLOSURE |
| equal18 | 7 | 106.666666666666666666 | 693.333333333333333332 | 250.000000000000036 | 0.4267 | MATCHES-DISCLOSURE |
| equal18 | 8 | 97.777777777777777777 | 586.666666666666666666 | 250.000000000000036 | 0.3911 | MATCHES-DISCLOSURE |
| equal18 | 9 | 88.888888888888888888 | 488.888888888888888888 | 250.000000000000036 | 0.3556 | MATCHES-DISCLOSURE |
| equal18 | 10 | 80 | 399.999999999999999999 | 250.000000000000036 | 0.3200 | MATCHES-DISCLOSURE |
| equal18 | 11 | 71.111111111111111111 | 319.999999999999999999 | 250.000000000000036 | 0.2844 | MATCHES-DISCLOSURE |
| equal18 | 12 | 62.222222222222222222 | 248.888888888888888888 | 250.000000000000036 | 0.2489 | MATCHES-DISCLOSURE |
| equal18 | 13 | 53.333333333333333333 | 186.666666666666666666 | 250.000000000000036 | 0.2133 | MATCHES-DISCLOSURE |
| equal18 | 14 | 44.444444444444444444 | 133.333333333333333333 | 250.000000000000036 | 0.1778 | MATCHES-DISCLOSURE |
| equal18 | 15 | 35.555555555555555555 | 88.888888888888888889 | 250.000000000000036 | 0.1422 | MATCHES-DISCLOSURE |
| equal18 | 16 | 26.666666666666666666 | 53.333333333333333333 | 250.000000000000036 | 0.1067 | MATCHES-DISCLOSURE |
| equal18 | 17 | 17.777777777777777777 | 26.666666666666666667 | 250.000000000000036 | 0.0711 | MATCHES-DISCLOSURE |
| equal18 | 18 | 8.888888888888888888 | 8.888888888888888889 | 250.000000000000036 | 0.0356 | MATCHES-DISCLOSURE |
| linear40000 | 1 | 9473.684210526315789473 | 61010.526315789473684209 | 9473.684210526317153685 | 1.0000 | MATCHES-DISCLOSURE |
| linear40000 | 2 | 5726.315789473684210526 | 51536.842105263157894736 | 9473.684210526317153685 | 0.6044 | MATCHES-DISCLOSURE |
| linear40000 | 3 | 5389.473684210526315789 | 45810.526315789473684209 | 9473.684210526317153685 | 0.5689 | MATCHES-DISCLOSURE |
| linear40000 | 4 | 5052.631578947368421052 | 40421.05263157894736842 | 9473.684210526317153685 | 0.5333 | MATCHES-DISCLOSURE |
| linear40000 | 5 | 4715.789473684210526315 | 35368.421052631578947367 | 9473.684210526317153685 | 0.4978 | MATCHES-DISCLOSURE |
| linear40000 | 6 | 4378.947368421052631578 | 30652.631578947368421052 | 9473.684210526317153685 | 0.4622 | MATCHES-DISCLOSURE |
| linear40000 | 7 | 4042.105263157894736842 | 26273.684210526315789473 | 9473.684210526317153685 | 0.4267 | MATCHES-DISCLOSURE |
| linear40000 | 8 | 3705.263157894736842105 | 22231.578947368421052631 | 9473.684210526317153685 | 0.3911 | MATCHES-DISCLOSURE |
| linear40000 | 9 | 3368.421052631578947368 | 18526.315789473684210526 | 9473.684210526317153685 | 0.3556 | MATCHES-DISCLOSURE |
| linear40000 | 10 | 3031.578947368421052631 | 15157.894736842105263157 | 9473.684210526317153685 | 0.3200 | MATCHES-DISCLOSURE |
| linear40000 | 11 | 2694.736842105263157894 | 12126.315789473684210526 | 9473.684210526317153685 | 0.2844 | MATCHES-DISCLOSURE |
| linear40000 | 12 | 2357.894736842105263157 | 9431.578947368421052631 | 9473.684210526317153685 | 0.2489 | MATCHES-DISCLOSURE |
| linear40000 | 13 | 2021.05263157894736842 | 7073.684210526315789473 | 9473.684210526317153685 | 0.2133 | MATCHES-DISCLOSURE |
| linear40000 | 14 | 1684.210526315789473684 | 5052.631578947368421052 | 9473.684210526317153685 | 0.1778 | MATCHES-DISCLOSURE |
| linear40000 | 15 | 1347.368421052631578947 | 3368.421052631578947368 | 9473.684210526317153685 | 0.1422 | MATCHES-DISCLOSURE |
| linear40000 | 16 | 1010.52631578947368421 | 2021.052631578947368421 | 9473.684210526317153685 | 0.1067 | MATCHES-DISCLOSURE |
| linear40000 | 17 | 673.684210526315789473 | 1010.52631578947368421 | 9473.684210526317153685 | 0.0711 | MATCHES-DISCLOSURE |
| linear40000 | 18 | 336.842105263157894736 | 336.842105263157894737 | 9473.684210526317153685 | 0.0356 | MATCHES-DISCLOSURE |
| rain | 1 | not measured (fixed schedule of the rain example) |  |  |  |  |
| rain | 2 | not measured (fixed schedule of the rain example) |  |  |  |  |

(a) confirmed: yes; the numbers go on the sponsor page.
This flags OQ-3's step: 7 cells leak more than 0.5 of X when the news breaks before window 2 or earlier (three at window 1: 1.0000; linear18 at window 1: 1.0000; linear18 at window 2: 0.6044; equal18 at window 1: 1.0000; equal18 at window 2: 0.6044; linear40000 at window 1: 1.0000; linear40000 at window 2: 0.6044).

## OQ-29 (resolution incentives), T-29, T-45, T-46

The registered rule is "forcing INVALID under (e) costs at least as much as flipping an outcome". What "the cost to flip an outcome" means decides the outcome, so T-29 is judged on both bases, side by side. The flip is played in the model: the cheapest strict majority of the stake, 51 of 100 equal jurors, votes against the truth and the market ends NO (the bound's own attack cost, half of the stake, is 50000000).

2026-12-12 (O-24): the attack cost now counts the stake that carries a level-0 round; the bribe ceiling and the `attackCostBound` recorded here (25,000,000 and 50,000,000) now read 5,000,000 and 10,000,000 on a rerun. T-28's verdicts are unchanged.

Loss basis: what each side loses. A flip loses 0: the winning majority is not slashed (the 2450000 slash falls on the jurors who voted with the truth). Forcing INVALID loses its bond, and T-46 its slash as well.

| shape | forcing path | forcing (loss) | flip (loss) | flip - forcing | verdict under (e) |
| --- | --- | --- | --- | --- | --- |
| equal | T-45/addEscrow | 50 | 0 | -50 | PASS |
| equal | T-45/dustCommit | 860.000000000000000081 | 0 | -860.000000000000000081 | PASS |
| equal | T-46 (50%) | 50 | 0 | -50 | PASS |
| zipf | T-45/addEscrow | 50 | 0 | -50 | PASS |
| zipf | T-45/dustCommit | 410.000000000000000036 | 0 | -410.000000000000000036 | PASS |
| oneHolder30 | T-45/addEscrow | 50 | 0 | -50 | PASS |
| oneHolder30 | T-45/dustCommit | 770.000000000000000072 | 0 | -770.000000000000000072 | PASS |

Held-stake basis: the capital each side must hold. A flip holds a majority of the stake; a stall holds the stake it conflicts or withholds (T-46 is modelled on equal stakes only; at exactly 50% a cartel holds 50000000 against a flip that needs a strict majority).

| shape | forcing path | forcing (held stake) | flip (held stake) | flip - forcing | verdict under (e) |
| --- | --- | --- | --- | --- | --- |
| equal | T-45/addEscrow | 81000000 | 51000000 | -30000000 | PASS |
| equal | T-45/dustCommit | 81000000 | 51000000 | -30000000 | PASS |
| equal | T-46 (50%) | 50000000 | 51000000 | 1000000 | FAIL |
| zipf | T-45/addEscrow | 80475330.407303043213284104 | 52393663.920065572650550866 | -28081666.487237470562733238 | PASS |
| zipf | T-45/dustCommit | 80475330.407303043213284104 | 52393663.920065572650550866 | -28081666.487237470562733238 | PASS |
| oneHolder30 | T-45/addEscrow | 80202020.20202020202020197 | 50505050.50505050505050503 | -29696969.69696969696969694 | PASS |
| oneHolder30 | T-45/dustCommit | 80202020.20202020202020197 | 50505050.50505050505050503 | -29696969.69696969696969694 | PASS |

Verdict under (e): loss basis PASS; held-stake basis FAIL (equal: T-46 (50%)).
The two bases disagree: the outcome depends on what "cost to flip" means, and the user chooses the basis; no basis is picked here. Task 6's FAIL against a benchmark of 0 was provisional.

T-13b, apart: a sponsor that controls the source sets the outcome by withholding the result, at no cost; it is not a juror flip and is not compared with the cost of one (an OQ-15 disclosure gap); its cost is 0.

The T-28 bribe, loss basis only: bribe ceiling: the most a briber could rationally pay, paid as a transfer by the briber (a loss for the briber, not capital held and not a slash), is 25000000 (the open payouts the bound allows a flip to win, a quarter of the stake). The cheapest juror path forces INVALID at a loss of 50: any bribe above 50 is a FAIL (forcing is cheaper than the bribe), a bribe at or below it a PASS. At the ceiling: FAIL; at 50: PASS. Held-stake basis: not comparable (a payment against a held stake).

2026-12-12 (O-24): the attack cost now counts the stake that carries a level-0 round; the bribe ceiling and the `attackCostBound` recorded here (25,000,000 and 50,000,000) now read 5,000,000 and 10,000,000 on a rerun. T-28's verdicts are unchanged.

The residual T-45 path under (e) (quorum denial by self-conflict stays open; only OQ-29 (b), not modelled, closes it): price 50 shares lost, 81000000 held (81 jurors, equal, addEscrow).

| shape | route | conflicted jurors | conflicted stake (held) | price of the stall (loss) | flip loss | flip held stake | jurors to flip | held / flip held | minimum is tight | loss basis | held-stake basis |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| equal | addEscrow | 81 | 81000000 | 50 | 0 | 51000000 | 51 | 1.5882 | yes | PASS | PASS |
| equal | dustCommit | 81 | 81000000 | 860.000000000000000081 | 0 | 51000000 | 51 | 1.5882 | yes | PASS | PASS |
| zipf | addEscrow | 36 | 80475330.407303043213284104 | 50 | 0 | 52393663.920065572650550866 | 8 | 1.5360 | yes | PASS | PASS |
| zipf | dustCommit | 36 | 80475330.407303043213284104 | 410.000000000000000036 | 0 | 52393663.920065572650550866 | 8 | 1.5360 | yes | PASS | PASS |
| oneHolder30 | addEscrow | 72 | 80202020.20202020202020197 | 50 | 0 | 50505050.50505050505050503 | 30 | 1.5880 | yes | PASS | PASS |
| oneHolder30 | dustCommit | 72 | 80202020.20202020202020197 | 770.000000000000000072 | 0 | 50505050.50505050505050503 | 30 | 1.5880 | yes | PASS | PASS |

T-46, the true slash under (e) is (2c - 100)% of the total stake for a cartel of c% (it withholds only the jurors it needs to, because a tie restarts the round), beside the registered 10% of the cartel's weight, at an INVALID value equal to the registered slash:

| cartel share | rules | stall possible | withheld jurors | slash | (2c - 100)% of the total stake | registered slash | slash holds | net | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | today | no | 10 | 1000000 | n/a | 1000000 | yes | -1000000 | MEASURED-AND-REPORTED |
| 10 | oq29e | no | 10 | 1000000 | n/a | 1000000 | yes | -1000000 | PASS |
| 20 | today | no | 20 | 2000000 | n/a | 2000000 | yes | -2000000 | MEASURED-AND-REPORTED |
| 20 | oq29e | no | 20 | 2000000 | n/a | 2000000 | yes | -2000000 | PASS |
| 30 | today | no | 30 | 3000000 | n/a | 3000000 | yes | -3000000 | MEASURED-AND-REPORTED |
| 30 | oq29e | no | 30 | 3000000 | n/a | 3000000 | yes | -3000000 | PASS |
| 40 | today | no | 40 | 4000000 | n/a | 4000000 | yes | -4000000 | MEASURED-AND-REPORTED |
| 40 | oq29e | no | 40 | 4000000 | n/a | 4000000 | yes | -4000000 | PASS |
| 45 | today | no | 45 | 4500000 | n/a | 4500000 | yes | -4500000 | MEASURED-AND-REPORTED |
| 45 | oq29e | no | 45 | 4500000 | n/a | 4500000 | yes | -4500000 | PASS |
| 50 | today | yes | 0 | 0 | 0 | 5000000 | no | 4999950 | MEASURED-AND-REPORTED |
| 50 | oq29e | yes | 0 | 0 | 0 | 5000000 | no | 4999950 | FAIL |
| 51 | today | yes | 2 | 0 | 2000000 | 5100000 | no | 5099950 | MEASURED-AND-REPORTED |
| 51 | oq29e | yes | 2 | 2000000 | 2000000 | 5100000 | no | 3099950 | FAIL |
| 52 | today | yes | 4 | 0 | 4000000 | 5200000 | no | 5199950 | MEASURED-AND-REPORTED |
| 52 | oq29e | yes | 4 | 4000000 | 4000000 | 5200000 | no | 1199950 | FAIL |
| 53 | today | yes | 6 | 0 | 6000000 | 5300000 | no | 5299950 | MEASURED-AND-REPORTED |
| 53 | oq29e | yes | 6 | 6000000 | 6000000 | 5300000 | yes | -700050 | PASS |
| 54 | today | yes | 8 | 0 | 8000000 | 5400000 | no | 5399950 | MEASURED-AND-REPORTED |
| 54 | oq29e | yes | 8 | 8000000 | 8000000 | 5400000 | yes | -2600050 | PASS |
| 55 | today | yes | 10 | 0 | 10000000 | 5500000 | no | 5499950 | MEASURED-AND-REPORTED |
| 55 | oq29e | yes | 10 | 10000000 | 10000000 | 5500000 | yes | -4500050 | PASS |
| 60 | today | yes | 20 | 0 | 20000000 | 6000000 | no | 5999950 | MEASURED-AND-REPORTED |
| 60 | oq29e | yes | 20 | 20000000 | 20000000 | 6000000 | yes | -14000050 | PASS |

The registered T-46 rule fails at 50%, 51%, 52% under (e); the FAIL stands (no verdict is changed).

## OQ-18 (sponsor cost)

delivered by scripts/q13/sponsor-cost.ts (plan section 6)
