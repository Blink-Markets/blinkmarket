# Next generation, stages 4 and 5: bounties. Implementation plan

**Goal.** A sponsor can pay for a good forecast of an open market. Forecasters commit, reveal and are paid by how much their forecast improved the baseline once the market is final. The sponsor never gets back more than it put in, and no bounty ever pays from another one's shares. `p2-alpha-1` keeps working from the same code.

**Done when** (from the [roadmap](../../ROADMAP.md)):
- Stage 4: the baseline matches the reference model.
- Stage 5: the spec's rain example matches exactly for YES, NO and INVALID.

**Source.** Issue #93 and the [design spec](../specs/2026-11-23-next-generation-design.md): §4.2 to §4.7, §4.10, §6, §7, §9, as changed by O-20 to O-65 in its §2.2. This plan does not repeat their reasons. Where an older paragraph of the spec and an O entry differ, the O entry holds.

**How to run it.** One task, one pull request, in order. Roles, briefs and review rounds follow [AGENT_PROCESS.md](../../AGENT_PROCESS.md). Tasks 3, 4, 6 and 7 move money or decide a market, so they get an adversarial review. Before a merge, masaun reviews the contracts and ozzyshaik the back end.

**Why here.** Stages 2b (early exit, #150), 2c (late juror stake, #91) and 3 (settlement) all edit `BlinkMarkets` and `BlinkResolution`. Task 1 touches neither and can start at once. Task 2 starts when those three are merged. The interfaces freeze after Task 8. If time runs short before the freeze, bounties wait and early exit stays (O-58).

**Plain terms used below.**
- **Baseline**: the forecast a bounty currently stands behind. The sponsor sets the first one.
- **Window**: one round of a bounty, with a commit phase and a reveal phase.
- **Allowance**: the most exposure a window fills. It shrinks from one window to the next.
- **Deposit, lock**: what a forecaster pays in when it commits, and the part that stays after the reveal and the fill.
- **Bound shares**: what a wrong result could move in a market: its maximum payout plus the forecasts' exposure. The security bound limits the sum over all markets.
- **Base unit**: the smallest amount, 10^−18 of a share.

---

## 1. Scope

**In scope**
- The contract `BlinkBounties`, with every function of spec §4.2 and the query of §4.10.
- The bound ledger in `BlinkMarkets`, and `BlinkJurors` reading it.
- The juror conflict for forecasters and sponsors, and proposer and challenger bonds on the bound shares, in `BlinkResolution`.
- What a deployment needs to include the contract: the deployer, the manifest, the verifier, the presets and the ABIs. Local stacks and drills deploy it from Task 2 on.
- The reference model where it does not follow the spec's later decisions.

**What stage 3 must leave ready**
- `finalize` and `resolveCreation` still remove a market's open payout in one place each, so that Task 2 replaces one line in each.
- The renames `overturnShareBps` and `overturnWinner` (OQ-17) are done. "Bounty" then only means the forecast bounty.
- Its progress entry gives the runtime size of every contract. Task 2 starts from those numbers.

**In stages 6 and 7, outlined in section 7**
- The index, the API, the SDK, the market page and the guides; the sponsor, forecaster and keeper agents; the drill.

**Out of scope**
- A payment to the proposer on a market with a bounty (O-64).
- The vault circuit breaker, the interest reserve and the share price in the bound (O-32, O-33).
- Credit from forecast scores and the maker's depth rule, which need no new generation (O-40).
- Any deployment.

## 2. What was measured first

A throwaway `BlinkBounties` with every function of §4.2 and §4.10, the ledger and the two changes in `BlinkResolution`, on top of the early-exit branches. It is not merged. Its tasks start from tests, not from that code.

**Sizes.** The limit for a contract is 24,576 bytes (EIP-170).

| Contract | Early exit | With bounties | Left |
| --- | --- | --- | --- |
| `BlinkBounties` | none | 18,328 | 6,248 |
| `BlinkMarkets` | 22,193 | 22,955 | 1,621 |
| `BlinkResolution` | 23,914 | 24,193 | 383 |
| `BlinkJurors` | 11,385 | 11,385 | 13,191 |
| `BlinkRegistry` | 8,981 | 9,109 | 15,467 |

`BlinkResolution` is the problem, because #91 changes it too. Each row below adds the prototype of #91, which has its stake rule (O-60) but not its split of the slash (O-61). None includes that split or stage 3:

| Layout | `BlinkResolution` | Left |
| --- | --- | --- |
| `BlinkResolution` asks `BlinkBounties` itself, as spec §4.6 says | 24,606 | **30 over the limit** |
| `BlinkJurors` answers both conflict questions | 24,321 | 255 |
| The same, and `BlinkResolution` reads only the parameters it uses | 23,664 | 912 |

Putting the bounty parameters into `Params`, as spec §4.7 says, costs `BlinkResolution` another 264 bytes, because it decodes the whole struct.

**The contract against the reference model.** 200 random scenarios of openings, co-sponsors, commits, reveals, missed reveals, closes, releases, settlements on all three outcomes, claims and sweeps: 8,152 steps, of which 6,092 were accepted. On each step both sides accepted, or refused with the same error name; every event field, the contract's balance and the bound total were equal; and nothing was left after the sweep. The markets, the registry and the token were mocks.

An earlier run stopped on a real difference. The model refuses an `addEscrow` whose scaled schedule is one base unit over the step limit. O-23 allows that unit, and the contract follows O-23. With the model corrected, all scenarios agree.

**Gas**, against the same mocks, so without the cost of the real `registry.params()` and the security check:

| Call | Most gas seen |
| --- | --- |
| `openBounty`, up to 4 windows | 480,000 |
| `openBounty`, 24 windows | 1,442,000 |
| `addEscrow`, 24 windows | 323,000 |
| `commit` | 383,000 |
| `reveal` | 231,000 |
| `closeWindow` | 201,000 |
| `releaseUnfilled` | 258,000 |
| `settle` | 278,000 |
| `settle` that first closes 24 windows, one of them with reveals | 740,000 |
| `claimForecast`, `claimEscrow`, `sweepResidue` | 81,000 |

So 24 windows, the pick of the simulation, need not be lowered for gas. Task 8 measures again on the real contracts.

## 3. Decisions made in this plan

The review should challenge them. Those that change the spec's interface are in its O-65.

1. **`BlinkJurors` answers the juror conflict.** A new view `isConflicted(marketId, account)` is true for an interest in the market (`BlinkMarkets.hasInterest`) or a stake in its bounty (`BlinkBounties.hasStake`), and `commitVote` asks only that. The rule of §4.6 does not change. `hasInterest` itself must not change its meaning: the reference trader uses it to know that nothing is left to redeem, and a forecaster with a bounty stake would never reach that.
2. **`BlinkResolution` reads a smaller struct.** `BlinkRegistry.resolutionParams()` returns the fields it uses. `params()` stays as it is for everyone else. Both come from the same storage, so they cannot differ.
3. **Bounty parameters live in `BlinkBounties`.** Its constructor takes a `BountyParams` struct, checks it with the rules of §4.7 and returns it from `params()`. No other contract needs them, and `Params` is read whole on every call that needs one field.
4. **The ledger keeps one number per market, in shares.** `openBoundShares()` replaces `openPayoutTotal()`, and `boundSharesOf(id)` is the market's part. Spec §4.4's `boundValueAssets()`, `pokePrice()` and the breaker views are not built, since the bound has no price (O-32, O-33). The limit per creator still counts only `maxPayout`.
5. **Allowances are at most 2^96 − 1**, one less than §4.0 allows, so that they fit in `uint96`. The constant is in the contract and not a parameter.
6. **A sponsor needs no role.** Any address with shares can open a bounty or add to one. A forecaster needs the TRADER role (O-55).
7. **`manipulationCost` and `baseline` count due windows as closed.** The numbers then do not depend on whether a keeper has come by.
8. **One differential test, not a second set of fixtures.** A seeded test sends the same scenario to the model and to the contracts on a local chain, like `tests/anvil/resolution-differential.test.ts`. The worked example is a Foundry test.
9. **`BlinkBounties` is deployed last**, as the fifth contract of a generation, so that the order of the other four does not change.

**Decided by the user on 2027-01-01 (O-64).** Nobody is paid extra for proposing the result of a market with a bounty. Section 7 says how the testnet measures whether that is enough.

No question blocks the start.

## 4. Tasks: stage 4

### Task 1. The reference model follows the later decisions

**Files.** `packages/mechanism-model/src/bounty.ts`, `bound.ts`; `scripts/q13/scenarios.ts`; `tests/mechanism-model-bounty.test.ts`, `mechanism-model-bound.test.ts`, `q13-scenarios.test.ts`, `q13-scenarios-picks.test.ts`; the comment in `scripts/q13/run-all.ts`.

- [ ] `addEscrow` allows one base unit per step (O-23). `openBounty` allows none.
- [ ] `KNOWN_STEP_DIVERGENCE_CLASSES` and its checks go, because the class can no longer occur. A divergence of that name is then reported like any other.
- [ ] The bound ledger gets the check of O-32, shares against shares. The older check stays next to it, because the recorded simulation runs and the mainnet design use it.
- [ ] The recorded results under `docs/superpowers/specs/2026-12-04-q13-simulation-results/` are not rewritten.

Tests, written first:
- [ ] B = 20 and 19 scaled by 4/3 gives 26 and 25 and passes; a second allowance two units above the limit is refused; the same one-unit excess in `openBounty` is refused.
- [ ] 4,000 shares of stake leave room for exactly 200 bound shares, and one base unit more is refused.

### Task 2. The bound ledger and the fifth contract

**Files.** `contracts/src/protocol/BlinkTypes.sol`, `BlinkMarkets.sol`, `BlinkJurors.sol`, `BlinkRegistry.sol`, a new `BlinkBounties.sol` with `interfaces/IBlinkBounties.sol`, and the suites; `packages/schemas/src/protocol-params.ts`, `deployment.ts`; `packages/adapters/src/protocol-abi.ts`, `protocol-deployer.ts`, `deployment-verifier.ts`; `packages/domain/src/protocol-reducer.ts` and its tests; `packages/client/src/agent-abi.ts`; `examples/agents/src/roles/creator.ts`; `tests/agents-short-funds.test.ts`, `tests/anvil/security-room.test.ts`, `tests/anvil/protocol-deploy.test.ts`; `apps/web/content/docs/{concepts,contracts,creator,trust}.md`, `apps/web/lib/docs/sketches.ts` where they name the old total for the next generation; `docs/P1_PROTOCOL_CONTRACTS.md`.

- [ ] `GenerationAddresses` gains `bounties`. `BlinkBounties` holds only its constructor, its checks and `params()` here.
- [ ] `increaseBound` and `decreaseBound`, for `BlinkBounties` alone. An increase is checked, also with 0 shares. A decrease never is. After a market has left the ledger, both do nothing.
- [ ] `BoundChanged` on every change, `createMarket`, `finalize` and `resolveCreation` included.
- [ ] The reducer handles `BoundChanged` in the same pull request. The index stops at an event it cannot decode or has no case for, so the first `createMarket` would otherwise stop every local stack and drill. It keeps the bound of each market and fails when the event's two sums differ from its own. The bound is stored with the market's row, as an optional field that `p2-alpha-1` does not have, and the total is the sum over the markets. The index loads its state from PostgreSQL for each range, so a sum that is not stored would be lost. The ledger's own table and the API wait for stage 6.
- [ ] `BlinkBounties` stays out of the log reader until stage 6. The reader follows a fixed list of contracts, so the events of a bounty do not reach it.
- [ ] `requestUnstake` reads `openBoundShares()`.
- [ ] The deployer predicts and deploys five contracts. The manifest names the fifth and its parameters, and the verifier compares both with the chain. The manifest of `p2-alpha-1` and its frozen ABIs do not change, and code that reads the total picks the name by generation.
- [ ] The schema of the bounty parameters repeats every rule of the constructor. `BlinkBounties` is deployed last, so a bad value would otherwise show only after the other four contracts are on chain.
- [ ] The testnet preset:

  | Parameter | Value | From |
  | --- | --- | --- |
  | `forecastCommitSeconds`, `forecastRevealSeconds` | 3,600 and 43,200 | O-34 |
  | `minEntryFeeWad`, `maxEntryFeeWad` | 0.01% and 0.02% | Simulation |
  | `maxWindows`, `minAllowanceStepBps` | 24 and 500 | Simulation |
  | `maxFundingLead` | 7 days | Simulation |
  | `minAllowance`, `minEscrowAdd` | 5 shares | O-34 |
  | `minCommitDeposit` | 0.1 shares | O-34 |
  | `b0MinWad`, `b0MaxWad` | 1% and 99% | OQ-13 |
  | `bandStepWad`, `reportStepWad` | 0.01% | OQ-13 |
  | `burn` | `0x…dEaD`, as in `MockYieldVault` | A-16 |

Tests, written first:
- [ ] Only `BlinkBounties` can move the ledger.
- [ ] An increase to exactly the limit passes, and one base unit more reverts `SecurityBoundExceeded`. An increase of 0 reverts when the bound is already broken. A decrease passes then.
- [ ] After FINAL and after CANCELLED, `boundSharesOf` is 0, the sum has lost the whole entry, and both calls change nothing and do not revert.
- [ ] An unstake that the forecasts' exposure alone forbids reverts `UnstakeBreaksSecurity`.
- [ ] One case per rule of the constructor, and a wrong predicted address.
- [ ] The reducer folds the creation and the end of a market, FINAL and CANCELLED, with their `BoundChanged`. A wrong market sum and a wrong total each fail. Two markets folded in two separate ranges through the store verify with no differences. A journal of `p2-alpha-1` gives the same projection as before.
- [ ] A bounty parameter that breaks a rule of the constructor is refused by the schema, before the deployer sends anything.
- [ ] A manifest without the fifth contract is refused for this generation and accepted for `p2-alpha-1`. A parameter that differs from the chain fails the verifier.

### Task 3. Opening and funding

**Files.** `BlinkBounties.sol`, its interface, a new `contracts/test/protocol/Bounties.t.sol`; both ABI files.

- [ ] `openBounty`, `addEscrow`, `escrowRequirement`, `bountyOf`, `windowOf`, `sponsorsOf`, `hasStake`, `BountyOpened`, `EscrowAdded`.
- [ ] The balance is read before and after each transfer in, and a difference reverts `UnexpectedTransferAmount`.

Tests, written first:
- [ ] Every row of the error table of §4.2.3, each at its limit and one unit past it.
- [ ] The rain example needs 490 shares plus 6,000 base units; 490 alone reverts `InsufficientEscrow`.
- [ ] A second sponsor that adds 245 shares and 3,000 base units makes the allowances exactly 1,500, 900 and 450. The two cases of Task 1 behave as in the model.
- [ ] Nothing can be added from the first window's start on, and nobody can take escrow out.
- [ ] A bounty needs an OPEN market, so one that is still PENDING, and could be cancelled or moved, has none. No path cancels an OPEN market, so an escrow always reaches `settle`.
- [ ] `sponsorsOf` by pages, and a list of 1,000 sponsors that changes the cost of no other call.

### Task 4. Commit, reveal and close

**Files.** As Task 3, and a new `contracts/test/protocol/BountyInvariant.t.sol`.

- [ ] `commit`, `reveal`, `closeWindow`, `baseline`, `depositFor`, `commitmentOf`, `commitOf`, their events, and the closing of due windows inside `commit`.
- [ ] The window cap of OQ-16, counted toward the ledger.
- [ ] Every rounding direction of §4.0: what a forecaster owes rounds up, what it receives rounds down.

Tests, written first:
- [ ] The deposits, locks and baselines of the rain example, and its 570 bound shares.
- [ ] Each phase boundary to the second. A commit in the last second works and one at the end does not; the same for a reveal.
- [ ] A commitment of another account, window, market or contract cannot be revealed. Anyone holding the preimage can reveal for the forecaster, and the refund goes to the forecaster.
- [ ] The five steps of §9.2 for the window cap, with the bound broken in between. Reveals and closes still succeed.
- [ ] A window with no reveal leaves the baseline as it was. Windows close in order. `baseline` answers the same before and after a due close.
- [ ] A commit after a long silence closes every due window first and uses the right baseline.
- [ ] The invariant suite, `BountyProtocolInvariantTest`, so that `pnpm test:contracts:seeds` matches its name. Its handler drives a market, sponsors, forecasters, jurors and time on the real contracts. It asserts I-1 to I-7, I-10 to I-13, I-16 to I-19, I-21 and I-22, as far as they apply before settlement.

### Task 5. Close stage 4: the differential test

**Files.** A new `tests/anvil/bounty-differential.test.ts`; `scripts/verify-plan-areas.mjs` if the new paths need an area (a check, so its own pull request, which the owner merges); the progress record.

- [ ] Random scenarios with a printed seed, on the real markets, registry, jurors and vault. After every step, both sides agree on accepted or refused, the error name, every event field, the contract's balance, the baseline and the bound total.
- [ ] One environment variable replays one scenario, as in the resolution test.
- [ ] A recorded manual run, not part of the suite: faults put in one at a time, each caught by a test of Tasks 2 to 5. Leave out the window cap, the closing of due windows in `commit`, the check of an increase of 0, the rounding up of a deposit, the forecaster in the commitment, and the unit of O-23.
- [ ] Sizes and gas in the progress record.

## 5. Tasks: stage 5

### Task 6. Release, settle and claim

**Files.** `BlinkBounties.sol`, its interface and suites; both ABI files.

- [ ] `releaseUnfilled`, `settle`, `claimForecast`, `claimEscrow`, `sweepResidue` and their events.
- [ ] `settle` closes due windows first and waits for every missed commit to be released.
- [ ] `SolvencyGuardTriggered` and the pro rata payment behind it. It should never fire, so its test writes the state directly.

Tests, written first:
- [ ] The rain example from opening to sweep on YES, NO and INVALID, every amount to the base unit: 214.525 shares plus 6,000 base units back to the sponsor on YES; the whole escrow back and 294.525 burned on NO; every deposit and the escrow back and 2.90 to the treasury on INVALID; 225.00 forfeited by C's missed reveal.
- [ ] Every row of the error tables of §4.2.7 to §4.2.9.
- [ ] A missed commit forfeits at least what it would have kept with any report in its band (I-8), and never less than `minCommitDeposit`.
- [ ] Nobody can make another account's claim pay a different address or amount, or pay twice. Claims and releases work in any order.
- [ ] A claim that pays nothing reverts and does not hold up the sweep. A second sweep reverts `ResidueNotReady`.
- [ ] Two sponsors share a refund with one base unit left over, and the sweep burns it.
- [ ] Two bounties run at once, and neither balance ever pays the other (I-5).
- [ ] The invariant handler adds these calls and asserts I-8, I-9, I-14, I-15, I-24 and I-25 as well. I-20 comes with Task 7. I-23 needs exact arithmetic, so the reference model checks it. The differential test adds them, and ends with nothing held.

### Task 7. Jurors and bonds

**Files.** `BlinkResolution.sol`, `BlinkJurors.sol`, `BlinkRegistry.sol`, `BlinkTypes.sol`, their interfaces and suites; `packages/mechanism-model/src/resolution.ts`, `tests/anvil/resolution-differential.test.ts`; `examples/agents/src/lib/interest.ts`, `lib/resolution.ts`, `roles/juror.ts`, `proposer.ts`, `challenger.ts`; both ABI files; `docs/P1_PROTOCOL_CONTRACTS.md`.

- [ ] `resolutionParams()` first, with no change in behaviour and every suite green. It makes the room for the rest.
- [ ] `BlinkJurors.isConflicted`, and `commitVote` asks it.
- [ ] `propose` and `challengeResult` take the base bond from `boundSharesOf`. The creation bond, its challenge and the credit reports do not change: at creation the two numbers are equal.
- [ ] The juror agent asks the same question as the contract and skips. The proposer and the challenger agents read the bond they must pay from the chain, and the proposer closes due windows first. On `p2-alpha-1`, which has neither view, they keep `maxPairs` for the bond and `getPosition` for the conflict.
- [ ] The resolution differential test stops listing the bounty stake as left out.

Tests, written first:
- [ ] A forecaster, a sponsor and a co-sponsor cannot vote on the market, also after their claims, and can vote on another one. A trader with a position still cannot.
- [ ] `hasInterest` is false for an account that only has a bounty stake.
- [ ] With `maxPayout` 100 and 570 shares of exposure, both base bonds are 33.50 and the creation bond stays 5. Credit lowers them as before. Closing a due window lowers the next bond.
- [ ] On a `p2-alpha-1` manifest the juror, the proposer and the challenger call no function that its ABI lacks.
- [ ] The invariant handler lets forecasters and sponsors try to vote, and asserts I-20.
- [ ] `resolutionParams()` equals the same fields of `params()`, field by field.
- [ ] `BlinkResolution` stays within the size limit with at least 300 bytes left. If stage 3 used more than this plan expects, stop and report before dropping a rule.

### Task 8. The query, and closing stage 5

- [ ] `manipulationCost`, with the two costs of §4.10 rounded down: 0.94 and 10.20 for its example, equal costs in the last window, zero costs once no window is left, and the numbers of decision 7 before and after a due close.
- [ ] Gas of every call on the real contracts, with 24 windows and with many commits in one window. No call other than `openBounty`, `addEscrow`, `settle`, a close of due windows, the two views of the schedule and a page of `sponsorsOf` costs more when there are more windows, commits or sponsors.
- [ ] The random runs again with new seeds: the differential test over at least 200 scenarios, and `pnpm test:contracts:seeds`, which picks up the bounty handler by its name (Task 4).
- [ ] The manual faults of Task 5 again, and new ones: the missing wait for missed commits, a claim without its mark, the refund above the escrow, `hasStake` left out of the conflict, and bonds on `maxPayout`.
- [ ] Docs: `docs/P1_PROTOCOL_CONTRACTS.md`, `docs/ARCHITECTURE_GUIDE.md`, the roadmap, the progress record and issue #93. The list of accepted risks names T-13b, T-29, T-30 and T-46 (O-39) and the proposer's pay (O-64).
- [ ] The interfaces are frozen: the ABIs, the events and the manifest's shape.

## 6. Verification

`pnpm verify:plan` prints the commands for each diff, and its output decides. Expect, besides `pnpm check:changed`:

| Task | Commands |
| --- | --- |
| 1 | `pnpm q13:invariants`, on a small count and on the picks |
| 2 to 8 | `pnpm test:contracts`, `pnpm test:contracts:seeds`, `pnpm test:anvil` |
| 2, 7 | also `pnpm build:services`, `pnpm test:service-build`, `pnpm alpha:local`, `pnpm images:smoke`, and `node --import tsx --test tests/alpha/autonomous.test.ts` |
| 2 | also `pnpm build`, `pnpm test:browsers` and the pages export check, because `packages/schemas` changes |

## 7. What follows, in outline

Stages 6 and 7 get their own plan once the interfaces are frozen. This fixes what they build on.

**Stage 6, off-chain**
- **Index.** `BlinkBounties` joins the contracts the log reader follows. New tables hold bounties, windows, commits, sponsors and the history of the bound ledger. The bound of each market is in the index since Task 2. The reducer computes each amount itself and fails when an event says otherwise, as it does for trades. `SolvencyGuardTriggered` raises an alert.
- **API.** `GET /v1/bounties` lists open bounties. `GET /v1/markets/:id/bounty` gives the schedule, the baseline path, the sponsors, and the spec's location and sources. `GET /v1/markets/:id/bounty/entries` gives the commits, with a report only once it is revealed. `GET /v1/markets/:id/bounty/manipulation-cost` gives the numbers of §4.10. `GET /v1/markets/:id/consensus` returns the display kinds of §5.3. Lists are paged.
- **SDK.** Helpers for the commitment, the deposit, each transaction and the claims. The platform sends none of them.
- **Website.** The market page shows the paid baseline, and the guides cover the sponsor and the forecaster. Both are published when the generation opens.

**Stage 7, the drill**
- The sponsor opens and claims. The forecaster stores its salt before it commits, reveals in time and claims. The keeper closes, releases, settles and sweeps.
- One run from USDC to shares, bounty, forecasts, settlement, claims and back to USDC, on YES and on INVALID.
- A restart between commit and reveal. A lost salt costs the forfeit, so this is tested and not assumed.

**Measuring the proposer's pay (O-64).** The index can already tell a market that timed out with no proposal: it is final as INVALID and has no `Proposed` event. Stage 6 reports, for markets with and without a bounty, how many closed, how many of them had no proposal, and the escrow and bound shares of those. Results that the reference agents proposed are counted apart, because they can hide that nobody else would. The user decides before mainnet with these numbers. A change then needs a new generation, which mainnet has anyway.

## 8. Risks and review focus

1. **Space in `BlinkResolution`.** The measured 912 bytes include neither stage 3 nor the split of the slash in #91. Task 2 compiles the plan's layout on stage 3's result before anything else, and reports the number.
2. **Nobody proposes.** A market with a bounty and few trades pays its proposer almost nothing, while the bond grows with the bounty. Without a proposal it ends INVALID, the escrow goes back and good forecasters earn nothing. With 4,000 shares of juror stake all markets together have 200 bound shares, so a bond is at most about 10 shares. The reference proposers fill the gap on the testnet, and section 7 measures it.
3. **Money paths.** Follow every share from each call that takes it to each call that pays it, for each outcome: escrow, deposit, fee, forfeit, gain, residue. Check that nothing waits for a party that has no reason to act. `settle` waits for the release of missed commits, which anyone can call and which costs gas for each one. `minCommitDeposit` makes filling that list expensive.
4. **Capacity.** Commits use the same 200 shares as new markets. A window counts at most its cap, and only until it closes.
5. **Order of effects.** `commit`, `reveal` and the closes call `BlinkMarkets` and the vault share. State is written before, and every entry point that moves shares has the guard against re-entry.
6. **The model and the contract could share a mistake.** One person read one spec for both. The worked example, computed by hand in the spec, and the invariants do not depend on the model.
7. **The mocks of section 2.** The gas figures and the differential run did not touch the real `BlinkMarkets`. Task 5 is the first time they meet.
8. **Time.** The freeze is planned for the end of January 2027, and three stages come first. Task 1 can run now. O-58 says what gives way.
