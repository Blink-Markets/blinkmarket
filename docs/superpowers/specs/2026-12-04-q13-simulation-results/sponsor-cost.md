---
criteriaSha256: a12cb3f72f94a7f436be34f8ceebca44b64e08d60f40b30a55faf256fea2bcc8
amendmentsSha256: 49c2b2ced330f0e529d1659e0406070444b14fbd417cc3f9c31ec3c86c100f7e
mode: full
seed: 1
---

## The rain example

| outcome | G | L | F | M | cost | back to the sponsor | burned |
| --- | --- | --- | --- | --- | --- | --- | --- |
| YES | 278.375 | 0.000 | 2.90 | 0.00 | 275.475 | 214.525 | 0.000 |
| NO | 0.000 | 291.625 | 2.90 | 0.00 | 0.000 | 490.000 | 294.525 |
expected cost at q = 17/20: 234.15375; worst case X = 490.00

## Six scenarios, martingale world (18 windows, 300 sampled paths, seed 1)

| id | world | X, worst case | expected cost (se) | cost / X | expected net to forecasters | expected burn | share that reaches forecasters | earlier rule, script | earlier rule, same plays | paths with a shortened step | flags |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | martingale | 10000.00 | 1864.73 (127.4) | 18.6% | 446.43 | 1418.30 | 23.9% | 608.00 | 446.43 | 4.0% |  |
| B | martingale | 10000.00 | 1864.73 (127.4) | 18.6% | 446.43 | 1418.30 | 23.9% | 608.00 | 446.43 | 4.0% |  |
| C | martingale | 10000.00 | 809.55 (81.9) | 8.1% | -1090.84 | 1900.40 | -134.7% | -1254.00 | -1090.84 | 0.0% |  |
| D | martingale | 10000.00 | 4027.54 (235.8) | 40.3% | 2889.73 | 1137.81 | 71.7% | 3648.00 | 2889.73 | 70.0% |  |
| E | martingale | 100000.00 | 40761.78 (2364.8) | 40.8% | 29542.67 | 11219.12 | 72.5% | 36480.00 | 29542.67 | 70.0% |  |
| F | martingale | 12.50 | 5.10 (0.3) | 40.8% | 3.69 | 1.40 | 72.5% | 4.56 | 3.69 | 70.0% | below working floor (first allowance 50.00 shares) |

Notes:
- B equals A by construction: the yield on the collateral is not an input to the sponsor's cost, so the two rows are the same run.
- The script's 608 and 3,648 exclude fees (they are the sum over the windows of B_t (d^2 - sigma^2)); the "same plays" column is net of F (the forecasters' expected G - L - F - M), so the two columns differ by the fees as well as by the world.
- below working floor: the first allowance is smaller than the registered working floor of `minAllowance` (SQ3), so the scenario could not be opened as specified; the run lowers the floor to one base unit.
- paths with a shortened step: the share of sampled paths where the walk came within d of 1% or 99% and took a shorter step (the same step up and down); 0% in the revelation world.

## Six scenarios, revelation world (18 windows)

| id | world | X, worst case | expected cost (se) | cost / X | expected net to forecasters | expected burn | share that reaches forecasters | earlier rule, script | earlier rule, same plays | paths with a shortened step | flags |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | revelation | 10000.00 | 848.76 (exact) | 8.5% | -256.80 | 1105.56 | -30.3% | 608.00 | -256.80 | 0.0% |  |
| B | revelation | 10000.00 | 848.76 (exact) | 8.5% | -256.80 | 1105.56 | -30.3% | 608.00 | -256.80 | 0.0% |  |
| C | revelation | 10000.00 | 257.88 (exact) | 2.6% | -1540.80 | 1798.68 | -597.5% | -1254.00 | -1540.80 | 0.0% |  |
| D | revelation | 10000.00 | 2064.00 (exact) | 20.6% | 240.00 | 1824.00 | 11.6% | 3648.00 | 240.00 | 0.0% |  |
| E | revelation | 100000.00 | 21048.00 (exact) | 21.0% | 3080.00 | 17968.00 | 14.6% | 36480.00 | 3080.00 | 0.0% |  |
| F | revelation | 12.50 | 2.63 (exact) | 21.0% | 0.38 | 2.25 | 14.6% | 4.56 | 0.38 | 0.0% | below working floor (first allowance 50.00 shares) |

Notes:
- B equals A by construction: the yield on the collateral is not an input to the sponsor's cost, so the two rows are the same run.
- The script's 608 and 3,648 exclude fees (they are the sum over the windows of B_t (d^2 - sigma^2)); the "same plays" column is net of F (the forecasters' expected G - L - F - M), so the two columns differ by the fees as well as by the world.
- below working floor: the first allowance is smaller than the registered working floor of `minAllowance` (SQ3), so the scenario could not be opened as specified; the run lowers the floor to one base unit.
- paths with a shortened step: the share of sampled paths where the walk came within d of 1% or 99% and took a shorter step (the same step up and down); 0% in the revelation world.

## Cost against forecasters, edge and entry fee (scenario A around, 18 windows, 300 sampled paths)

| factor | value | expected cost (se) | cost / X | expected net to forecasters | share that reaches forecasters |
| --- | --- | --- | --- | --- | --- |
| forecasters | 1 | 2017.59 (130.3) | 20.2% | 692.46 | 34.3% |
| forecasters | 2 | 1920.94 (128.5) | 19.2% | 537.22 | 28.0% |
| forecasters | 5 | 1864.73 (127.4) | 18.6% | 446.43 | 23.9% |
| forecasters | 10 | 1846.12 (127.1) | 18.5% | 416.60 | 22.6% |
| edge | 2 | 618.30 (45.6) | 6.2% | -227.86 | -36.9% |
| edge | 3 | 1032.75 (72.8) | 10.3% | -65.09 | -6.3% |
| edge | 5 | 1864.73 (127.4) | 18.6% | 446.43 | 23.9% |
| edge | 7 | 2641.82 (174.4) | 26.4% | 1143.95 | 43.3% |
| edge | 10 | 3887.47 (233.5) | 38.9% | 2705.33 | 69.6% |
| entry fee | 0.00005 | 1899.53 (128.1) | 19.0% | 503.43 | 26.5% |
| entry fee | 0.0001 | 1887.88 (127.9) | 18.9% | 484.43 | 25.7% |
| entry fee | 0.0002 | 1864.73 (127.4) | 18.6% | 446.43 | 23.9% |
| entry fee | 0.0005 | 1795.56 (126.0) | 18.0% | 332.43 | 18.5% |
| entry fee | 0.001 | 1680.92 (123.5) | 16.8% | 142.43 | 8.5% |
| entry fee | 0.002 | 1458.73 (118.1) | 14.6% | -237.57 | -16.3% |
| entry fee | 0.005 | 892.55 (96.4) | 8.9% | -1377.57 | -154.3% |
