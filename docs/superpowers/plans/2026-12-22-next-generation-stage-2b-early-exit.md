# Next generation, stage 2b: early exit and one trader role. Implementation plan

**Goal.** A holder can sell its shares to a maker before the market closes and has the whole price at once. YES and NO in one account turn back into collateral by themselves. One role, TRADER, forecasts and trades. `p2-alpha-1` keeps working from the same code.

**Done when** (from the [roadmap](../../ROADMAP.md)): a trader sells before the close and has the whole price at once, and the escrow covers YES, NO and INVALID after any order of trades.

**Source.** Issue #150 and the decisions O-50 to O-58 in §2.2 of the [design spec](../specs/2026-11-23-next-generation-design.md). This plan does not repeat their reasons.

**How to run it.** One task, one pull request, in order, stacked on stage 2 after its Tasks 5 and 6. They stay drafts under the rule recorded in `docs/NEXT_GENERATION_PROGRESS.md`. Roles, briefs and review rounds follow [AGENT_PROCESS.md](../../AGENT_PROCESS.md). An Opus reviewer takes Task 3. Before a merge, masaun reviews the contracts and ozzyshaik the back end.

**Why here.** Stage 3 rewrites the finalize call and the fees around the same positions, and stage 4 adds the bound to `BlinkMarkets`. Doing this first means that both build on the final position and role.

**Plain terms used below.**
- **Cost**: what an account gets back for its open shares on INVALID.
- **Refund-only claim**: money paid on INVALID and worth nothing on YES or NO. A seller at a loss keeps one.
- **Deferred claim**: money paid at FINAL on YES or NO and worth nothing on INVALID. A maker's spread often ends up here.
- **Merge**: one YES and one NO of the same account burned for collateral.

---

## 1. Scope

**In scope**
- Selling to a maker, automatic merging, the new caps and the sale fee in `BlinkMarkets`, and the wider juror conflict in `BlinkResolution`.
- The TRADER role in the contracts, the schemas, the SDK, the API and the index.
- The index, the relay and the SDK for sales.
- The reference maker and one reference trader that forecasts and trades, and the drill.
- The attack runs of O-58.

**In stage 6, listed here so that nothing gets lost**
- Quotes over server-sent events: open requests to makers, and the quotes on its own request to a trader. Polling stays.
- The author's position next to each forecast (O-56).
- The website and the guides: seven roles instead of eight, the forecaster page merged into the trader page with the old address kept and pointing there, and every sentence that says "no early exit". They say who carries the INVALID risk and which gains wait for FINAL.
- The intro video, at the same length and with no new scene: one trader signs its probability and takes a side, in place of two lines and two characters. `docs/INTRO_VIDEO_SCRIPT.md` stops saying that nobody sells.
- A chart's last fill counts opening fills only. A sale is shown apart, because its low fee makes a false price cheap to print.

The website and the video are prepared then and published only when the new generation opens, because `p2-alpha-1` has two roles and no exit.

**Out of scope**
- An order book, an AMM, resting orders, partial fills and transferable positions (O-50).
- Trades as part of a forecaster's track record: an issue of its own, after the launch.
- The renames of contract fields: stage 3. `totalMintedPairs` keeps its name here and starts to fall when pairs merge.
- Any deployment.

## 2. What was measured first

Two throwaway prototypes. Neither is merged.

**An integer model of the rules**, without fees, on five accounts with random opens and sales:

| Question | Result |
| --- | --- |
| Does the escrow cover every outcome? | Yes. I-26 to I-29 held after each of about 131,000 accepted operations. |
| Does the buyer's refund need the cap of O-51? | Yes. Without it, 0.5 paid for ten crashed shares brings 7 back on INVALID. With it, 0.5. |
| Is the `minCost` of O-53 needed? | Yes. Ten skewed shares sold at 0.50 cost the buyer 4.9 on INVALID, and the seller gains it. |
| Which measure tells honest sales from skewed ones? | The shortfall of O-57. One unit less the cost of the pair does not: a trader that cuts a loss from 0.70 to 0.30 shows 0.40 on it, although the maker loses nothing on INVALID. |

| Sale to a maker | One unit less the pair's cost | Shortfall |
| --- | --- | --- |
| Bought at 0.30 from the same maker, sold back at 0.70 | 0.00 | 0.00 |
| Bought at 0.70 from the same maker, sold back at 0.30 | 0.40 | 0.00 |
| Bought at 0.30, sold at 0.70 to a maker that opened at 0.30 and 0.50 | 0.10 | 0.10 |
| Skewed shares of cost 0.01, sold at 0.50 | 0.49 | 0.49 |

**The contract change**, compiled on the branch of #149 to measure it, not tested:

| Contract | Before | After | Left under 24,576 bytes |
| --- | --- | --- | --- |
| `BlinkMarkets` | 20,548 | 22,128 | 2,448 |
| `BlinkResolution` | 23,936 | 23,914 | 662 |

## 3. Decisions made in this plan

The review should challenge them.

1. **One cost per account and market.** Merging leaves one side only, so a position is `yes`, `no`, `cost`, `refundOnly` and `deferred`. `positionCost` returns `cost + refundOnly`, the payout on INVALID.
2. **Rounding.** The cost of part of a position is rounded down, and the rest stays with the holder. Nothing is lost, so the sums of I-26 are exact and not within a tolerance.
3. **One entry point.** `fillQuote` serves both actions, so the checks on time, epoch, digest and signature exist once. An opening quote must have `minCost` 0, so that a wrong field is refused and not ignored.
4. **The sale fee is min(`minTakerFee`, price paid)**, so that a sale at a very low price does not revert. It joins the market's fee pool like every fee.
5. **`PositionMerged` comes after the fill's own event.** The index then sees the shares before it sees them burn.
6. **No new parameter.** `Params`, its presets and the manifest stay as they are.
7. **`redeem` stays one call** and pays shares, deferred and refund-only claims by the outcome. An account without shares but with a claim can call it.
8. **If the space runs out**, the position arithmetic moves to an external library, and no rule is dropped. The deployer and the verifier would then have to link it, so Task 3 reports the room left and stage 4 decides with that number.
9. **A maker pays before its own merge releases anything.** Its free balance must cover the whole price of a sale, or its side of an opening fill, although the merge in the same call may give it more back. This is the reading of "pays from `makerFree`" (O-50) that needs no extra rule.

No question blocks the start.

## 4. Tasks

### Task 1. The reference model of a position

**Files.** `packages/mechanism-model/src/positions.ts` and its export, `tests/`.

- [ ] Open, sell, merge, the caps and the payout on each outcome, in exact integers, with the fees of O-54.
- [ ] It checks I-26 to I-29 after every step.
- [ ] It writes a fixture of random operations with the state after each, from a fixed seed. Task 3 replays it.

Tests, written first: the examples of O-51 and O-52, the four rows of the table in section 2, and rounding with quantities that do not divide the cost.

### Task 2. One trader role

**Files.** `BlinkTypes.sol`, `BlinkRegistry.sol`, `BlinkMarkets.sol` and the suites; `packages/schemas/src/protocol.ts`, `packages/client/src/protocol-constants.ts`, `packages/application/src/forecasts.ts`, `rfq-relay.ts`; a migration for the role check of `0029_protocol_index.sql`; `examples/agents/src/lib/session.ts`; `docs/P1_PROTOCOL_CONTRACTS.md`.

- [ ] `TRADER` has number 2. Number 3 is retired: `joinRole` refuses it, and the later numbers do not move.
- [ ] The names follow the deployment. On `p2-alpha-1`, 2 is TAKER and 3 is FORECASTER, and the API checks those. One helper decides, not each caller.

Tests, written first:
- [ ] One stake lets an address fill a quote and submit a forecast.
- [ ] `joinRole` refuses number 3 and still accepts PROPOSER and CHALLENGER under their numbers.
- [ ] A journal of `p2-alpha-1` gives the same projection as before, and its API answers still name both roles.

### Task 3. Selling and merging in the contracts

**Files.** `BlinkMarkets.sol`, `BlinkResolution.sol`, `interfaces/IBlinkMarkets.sol` and the suites; `packages/adapters/src/protocol-abi.ts`, `packages/client/src/agent-abi.ts`; `docs/P1_PROTOCOL_CONTRACTS.md`.

- [ ] `Quote` with `action` and `minCost`, and the domain version 0.3.
- [ ] A sale: the times of O-50, the cost of O-51, the fee and caps of O-54. The seller needs no role.
- [ ] Merging inside every fill, for the taker and the maker.
- [ ] `redeem` and `positionCost` as in decisions 1 and 7.
- [ ] A view that says whether an account has any interest in a market. `commitVote` uses it in place of `getPosition`.
- [ ] Events for a sale and a merge that carry every amount the index needs.

Contract tests, each failing before the change:
- [ ] Every example of O-51 and O-52, settled as YES, NO and INVALID.
- [ ] The fixture of Task 1, step by step, with equal amounts to the last unit. `positionCost` adds cost and refund-only claims, so the replay needs a way to read the parts of a position.
- [ ] Cases the fixture does not reach: a maker that can pay its side of an opening fill but not its fee gets `InsufficientMakerBalance`; an account above the trader's cap that buys the other side and stays above it is refused; an opening fill above `maxFillShares` is refused.
- [ ] A sale records its fee under the seller in `feesPaidBy`. The fixture has only the pool.
- [ ] A sale reverts below `minCost`, above the shares held, at `closeAt`, in every state but `OPEN`, with an old epoch, and with a digest that was used or cancelled.
- [ ] A maker without the role cannot buy; a seller without a role can sell.
- [ ] A trader at the cap sells and opens again. A full market has room again after a merge. A close by buying the other side works in a full market when the escrow after both merges is within the cap: the pair cost at least one unit, or the maker merges enough pairs too, which can be fewer than the whole quantity. Otherwise it reverts, and a sale still works.
- [ ] An account with only a refund-only claim, or only a deferred one, cannot vote on the market and can redeem.
- [ ] A signature for domain version 0.2, or for the other action, is refused.
- [ ] The invariant suite adds sales and merges to its random calls and checks I-26 to I-29. Its check that costs add up to the escrow becomes I-26.
- [ ] A recorded manual run, not a test in the suite: faults put in one at a time, each caught. Leave out the cap on the cost moved, the deferred part, the refund-only part, the `minCost` check, and the wider juror conflict.

### Task 4. The index, the relay and the SDK

**Files.** `packages/domain/src/protocol-reducer.ts`, `packages/adapters/src/protocol-log-reader.ts`, `rfq-store.ts`, a migration, `packages/application/src/rfq-relay.ts`, `market-read.ts`, `packages/schemas/src/http.ts`, `packages/client/src/verify-quote.ts`, the OpenAPI file.

- [ ] The reducer computes each cost and claim itself and fails when an event says otherwise. The log reader compares them with the chain.
- [ ] A request for a sale: `action` in the body, no role check, a check of the shares held, and no `maxFillShares`. Quotes for a sale are listed highest first.
- [ ] A bid is refused when `makerFree` does not cover it or when `minCost` is above the cost that a sale would move.
- [ ] `verifySignedQuote` handles both actions and returns what the seller receives after the fee.
- [ ] Positions show the cost, both claims and the amount to redeem on each outcome.
- [ ] On `p2-alpha-1` a request to sell is refused with a reason that names the generation, and nothing else changes.

Tests, written first: a sale and a merge through the reducer and PostgreSQL, a wrong amount in each event, a rollback across a sale, and the unchanged `p2-alpha-1` journal.

### Task 5. The reference agents and the drill

**Files.** `examples/agents/src/roles/maker.ts`, `trader.ts`, `forecaster.ts`, `lib/env.ts`, `examples/agents/README.md`, `scripts/alpha-autonomous.ts`.

- [ ] The maker answers requests to sell by the rules of O-57.
- [ ] One trader watches the sources, runs its model once on a change, and then forecasts, opens, sells or waits. An operator can turn off either half. The role name `forecaster` still works on `p2-alpha-1`.
- [ ] A sale that is in flight is saved and settled after a restart, as a fill is today.
- [ ] The drill gains one scenario: buy, sell, buy again, and settle once as YES and once as INVALID. It checks both acceptance criteria of #150: the trader has usable collateral before FINAL, and the maker gets collateral back from the shares it takes in.

Tests, written first: the four rows of the table in section 2 as bids or refusals, both exit rules at their limits, entering again, and a restart between sending and confirming a sale.

### Task 6. The attack runs, and closing the stage

- [ ] Criteria for T-2, T-13b, T-29, T-50, T-52 and T-53 are committed before the run, as `scripts/q13/invalid/criteria.json` was, and the code owner approves them.
- [ ] The runs, with their results next to the earlier ones. A result that misses its criterion goes to the user, and the stage does not close over it.
- [ ] Docs: `docs/P1_PROTOCOL_CONTRACTS.md`, `docs/P2_OFFCHAIN_PROTOCOL.md`, `docs/ARCHITECTURE_GUIDE.md`, the roadmap and the progress record, with the room left in both contracts.

## 5. Verification

`pnpm verify:plan` prints the commands for each diff, and its output decides. Expect:

| Task | Commands besides `pnpm check:changed` |
| --- | --- |
| 1 | none |
| 2 to 5 | `pnpm test:contracts`, `pnpm test:contracts:seeds`, `pnpm test:anvil`, `pnpm build:services`, `pnpm test:service-build`, `pnpm test:postgres`, `pnpm drill:restore:test`, `pnpm alpha:local`, and `node --import tsx --test tests/alpha/autonomous.test.ts` |
| 2, 4 | also `pnpm build`, `pnpm test:browsers`, and the pages export check, because `packages/schemas` changes |

## 6. Risks and review focus

1. **The sums of I-26.** Every path that moves shares, cost or escrow must keep all three. Review each write to a position, and the order of the merge and the cap check in an opening fill.
2. **Contract space.** `BlinkResolution` has 662 bytes left and `BlinkMarkets` about 2,450, and stages 3 to 5 add to both.
3. **INVALID costs a buyer more than before.** A maker that signs `minCost` 0 can be made to lose almost the whole price. The SDK must not default it to 0 without saying so.
4. **A seller at a loss gains only from INVALID.** Its claim is what its shares already paid on INVALID before the sale, and all such claims stay under the escrow. T-29 and T-50 run again with it.
5. **Following a baseline gets riskier for a maker.** A mover can now buy before a drag and sell after it (T-2). The reference maker follows no baseline until its depth rule is built and measured with early exit.
6. **Quotes of two generations.** An agent that signs for the wrong domain version gets a refusal, not a wrong fill. Test both directions.
