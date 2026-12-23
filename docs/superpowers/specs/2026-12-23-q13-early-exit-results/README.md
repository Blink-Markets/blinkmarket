# The attacks that early exit changes: results

The user approved [the criteria](../../../../scripts/q13/early-exit/criteria.json) on 2026-12-23, before any of these ran, and the file has not changed since. `node --import tsx scripts/q13/early-exit/run.ts` writes [results.json](results.json) in under a minute. The rules are O-50 to O-58 of the [design spec](../2026-11-23-next-generation-design.md).

| Attack | Result | What was measured |
| --- | --- | --- |
| T-2 | Meets its rule | At or below the new safe depth no cell of 1,332 pays the mover. In the worked example the safe depth falls from 14.4 to 9.4 shares, and 136 shares pay 12.71 |
| T-13b | **Misses its rule as registered** | The escrow part is the disclosed saving in all 96 cells. One purchase and one sale never pay more than allowed (663 cells). Of 52,373 orders of purchases and sales, 4,048 pay more; see below |
| T-29 | Meets the rule for early exit. The row itself still fails, as before | A sale never raises what INVALID is worth (2,584 sales). The cheapest stall still costs nothing |
| T-50 | Meets its rule | The challenge chance at which a false proposal stops paying is never higher after a sale, and matches every prediction |
| T-52 | Meets its rule | A bid with the priced cost refuses every skewed offer. Of 1,577,792 bids the reference maker signs, none loses more than 0.20 a share on INVALID alone |
| T-53 | Meets its rule | A buyer is never owed more on INVALID than it paid (12,920 cells). Shares of cost 0.70 bought at 0.05 leave 0.05 to the buyer and 0.65 to the seller; `EarlyExitTest.test_aLossOnInvalid` has the same numbers on the contract |

## T-13b: what misses, and why

The rule allows the sponsor's trades to pay, on INVALID, the larger of nothing and the gain it had realised by its sales. An account that sells once at a gain and once at a loss has realised the sum of both. INVALID gives back the loss and leaves the gain, so it ends above that sum by the loss: at most 1.60 in these cells, for purchases of two shares each.

- **What does hold.** In all 52,373 orders the trades pay at most the gains of the sales that were above cost.
- **Early exit does not create it.** Keeping the losing shares until INVALID gives the same: refunding at cost cancels a loss whether the shares were sold or not (O-47).
- **What it means.** Whoever can force INVALID can cancel its trading losses and keep its earlier gains. T-29 and T-50 already count that value.

The criterion stays as registered. Whether to accept this result is the user's decision.

## What the results ask of later work

- **The safe depth.** At the depth published before early exit the mover now gains in 1,224 of 1,332 cells. The reference maker follows no baseline today (O-57). The depth rule of the bounty stage has to count the round trip, as `dragCell` does.
- **The shortfall limit is not free.** At the limit of 0.20 the maker keeps 4 points of margin, so a party that can bring about INVALID with a chance above 1 in 6 gains from it.
- **A `minCost` of 0** loses 0.49 a share on shares minted at 0.01 and bought at 0.50, as the protocol doc discloses.

## Limits

The markets run on the reference model, which the contract tests replay step by step. The percentage fee is left out everywhere but T-2, and so is the fixed fee of a sale; both only lower what an attacker gets. In T-2 the mover makes one drag and one correction, as in the registered sweep.
