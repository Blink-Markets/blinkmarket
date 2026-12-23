# The attacks that early exit changes: results

The user approved [the criteria](../../../../scripts/q13/early-exit/criteria.json) on 2026-12-23, before any of these ran, and the file has not changed since. `node --import tsx scripts/q13/early-exit/run.ts` writes [results.json](results.json) in about a minute. The rules are O-50 to O-58 of the [design spec](../2026-11-23-next-generation-design.md).

| Attack | Result | What was measured |
| --- | --- | --- |
| T-2 | Meets its rule, with a losing round trip counted as 0; see below | At or below the new safe depth no cell of 1,332 pays the mover. In the worked example the safe depth falls from 14.4 to 9.4 shares, and 136 shares pay 12.71 |
| T-13b | **Misses its rule as registered** | The escrow part is the disclosed saving in all 96 cells. One purchase and one sale never pay more than allowed (663 cells). Of 52,373 orders of purchases and sales, 4,048 pay more; see below |
| T-29 | Meets the rule for early exit. The row itself still fails, as before | A sale never raises what INVALID is worth (2,584 sales). The cheapest stall costs 0 at YES and at NO, and INVALID is worth 275.475 to the sponsor and 291.625 to the forecasters. All of these equal the figures of 2026-12-18 |
| T-50 | Meets its rule | The challenge chance at which a false proposal stops paying is never higher after a sale, and matches every prediction |
| T-52 | Meets its rule, but the limit protects less than it seems; see below | A bid refuses shares of a lower cost than it priced, in all 98,010 offers. Of 1,577,792 bids the reference maker signs, none loses more than 0.20 a share on INVALID alone |
| T-53 | Meets its rule | A buyer is never owed more on INVALID than it paid (12,920 cells). Shares of cost 0.70 bought at 0.05 leave 0.05 to the buyer and 0.65 to the seller; `EarlyExitTest.test_aLossOnInvalid` has the same numbers on the contract |

## T-2: the formula as registered

The registered new safe depth divides the certain cost by the gain of the held shares plus the gain of the round trip. In 108 of the 1,332 cells, the drags of 4 to 6 points, the round trip loses money. The run counts such a loss as 0, because a mover simply leaves the round trip out.

Taken word for word, the formula adds the loss, and the depth comes out too deep: in the 36 cells with a drag of 6 points, holding the shares alone then pays more than the tolerance. In the 72 cells of 4 and 5 points it gives no depth at all. The reading used here is the stricter one for a maker, but it is a reading, made after the criterion was registered.

## T-13b: what misses, and why

The rule allows the sponsor's trades to pay, on INVALID, the larger of nothing and the gain it had realised by its sales. An account that sells once at a gain and once at a loss has realised the sum of both. INVALID gives back the loss and leaves the gain, so it ends above that sum by the loss. The most in these cells is 1.60, for two shares a purchase and four steps. It is no bound: it grows with the size and the number of losing trades.

- **Where it comes from.** Without a sale, no order of purchases pays anything on INVALID: each cost comes back and no more. With sales, the trades pay exactly the sum of the gains of the sales above cost, in every order. So early exit is what lets a sponsor keep a gain through INVALID. That it keeps a realised gain was accepted with the criterion; that its losses do not count against it is the miss.
- **What early exit does not change.** Selling at a loss pays the same on INVALID as keeping those shares. The refund of a loss comes from the refund at cost (O-47).
- **What it means.** Whoever can force INVALID can trade on both outcomes, sell what gains and have the rest refunded.
- **The sponsor needs no price move.** With a second account it can mint cheap shares and sell them to a maker (see T-52). The rule counts that as a realised gain, so these runs, which play one sponsor account, do not show it as a miss. A sponsor that controls the source forces INVALID at no cost, so the break-even chance of T-52 does not protect the maker from it.

**Decided by the user on 2026-12-23.** The testnet keeps the rules as they are. The criterion stays as registered, the result stays recorded as a miss, and the risk is disclosed. It must be decided again before mainnet, together with the stall of T-29 that costs nothing. A limit on the price above the cost was not chosen: it would also refuse holders who take a profit.

## T-52: what the shortfall limit does not bound

The limit of 0.20 bounds what the maker's pair loses on INVALID and on no other outcome. It does not bound what the other party gains on INVALID, which is the price less the cost that moves. The two differ when the maker's own shares were expensive.

- **Example.** The maker sold YES at 0.10, so its NO cost 0.90, and its model now says 0.53. A party mints YES with itself at 0.01. The maker bids 0.4955 with a `minCost` of 0.01. The party gains 0.4855 a share on INVALID and pays 0.0345 on average otherwise, so it gains above a 6.6% chance of INVALID.
- **Over the grid.** The lowest such chance is 3.06%, at a maker's cost and probability of 0.99. In 298,236 of the 1,577,792 bids it is below 1 in 6.
- **What `minCost` does.** It refuses shares that are cheaper than those the maker priced. It does not refuse shares that were cheap when the maker priced them.
- **An honest seller with a gain gains the same way.** A limit on the price above the cost that moves would therefore also refuse holders who want to take a profit.

## What the results ask of later work

- **The safe depth.** At the depth published before early exit the mover now gains in 1,224 of 1,332 cells. The reference maker follows no baseline today (O-57). The depth rule of the bounty stage has to count the round trip, as `dragCell` does.
- **A `minCost` of 0** loses 0.49 a share on shares minted at 0.01 and bought at 0.50, as the protocol doc discloses.

## Limits

- The markets run on the reference model, which the contract tests replay step by step.
- The percentage fee is left out everywhere but T-2, and so is the fixed fee of a sale; both only lower what an attacker gets. In T-2 the mover makes one drag and one correction, as in the registered sweep.
- The orders of T-13b have at most four steps, at the five prices 0.10, 0.30, 0.50, 0.70 and 0.90. The refusals of T-52 are tried at the five prices 0.05, 0.25, 0.50, 0.75 and 0.95.
