# Next generation, stage 1: the unit of account. Implementation plan

**Goal.** Every amount of the next contract generation is counted in an 18-decimal vault share instead of 6-decimal bUSD. The local stack runs a whole market in shares, and `p2-alpha-1`, which counts in 6 decimals, keeps working from the same code.

**Done when** (from the [roadmap](../../ROADMAP.md)): one outcome share at 43% costs exactly 0.43 vault shares, plus the fee.

**Source.** The [design spec](../specs/2026-11-23-next-generation-design.md): §4.1, §4.4, §4.7, §4.11, §6 and the decisions O-31 and O-34 in §2.2. Issues #81 and #93.

**How to run it.** One task, one pull request, in order. Roles, briefs and review rounds follow [AGENT_PROCESS.md](../../AGENT_PROCESS.md). Tasks 2 and 3 change contracts that hold funds, so an Opus reviewer takes them.

**Plain terms used below.**
- **Share** (vault share): the token a depositor gets from the vault. It has 18 decimals and is the collateral of the new generation.
- **Outcome share**: a YES or NO position in a market. It pays one whole unit of collateral if it wins.
- **Asset**: the token inside the vault. USDC on the testnet. In the local stack and the tests it is a 6-decimal stand-in.
- **Base unit**: the smallest step of a token. One share is 10^18 base units, one bUSD is 10^6.
- **UNIT**: the base units in one whole unit of collateral.
- **Micros**: base units of a 6-decimal token.

---

## 1. Scope

**In scope**
- `MockYieldVault`, the testnet vault, with its tests.
- `UNIT` read from the collateral, and the price, credit and payout formulas that use it.
- The unit per deployment in the indexer, API, SDK and reference agents.
- The local stack, the drills and the chain tests on vault shares.
- The testnet amounts of O-34 for the parameters that exist today.

**Out of scope**
- The juror stake in shares, and removing the house tokens, the price source and the governor: stage 2.
- Who receives the fees, and when: stage 3. The renames of `bountyShareBps`, `bountyWinner` and `escrowMicros` in the `Market` struct go with it.
- The parameters of `BlinkBounties` (`minAllowance`, `minEscrowAdd`, `minCommitDeposit`): stage 4.
- New names for the API fields called `…Micros`, the SDK's deposit helper (O-31), the website and the guides: stage 6. The website describes the deployed `p2-alpha-1` until the switch.
- Any deployment.

## 2. What was measured first

A throwaway prototype of the contract changes ran before this plan was written. It is not merged. Its results shape the task order:

| Question | Result |
| --- | --- |
| Do the contract changes break anything while the collateral still has 6 decimals? | No: 329 of 329 contract tests pass. So the contracts can merge before any off-chain change. |
| What breaks when the test collateral becomes an 18-decimal share? | 23 tests, all from amounts written as raw micros or from the test setup. No contract defect was found. |
| Do the new sizes fit the 24,576-byte limit? | `BlinkMarkets` 18,633 to 18,691 bytes. `BlinkResolution` 22,973 to 22,932, after its unused `UNIT` is removed. `MockYieldVault` 4,710. |
| Does the vault's price behave? | With 4% a year, one share is worth about 1.00329 of the asset after 30 days. A donation of 1,000 moves it by 0. |

Three findings to keep in mind:

- **Fees no longer round at 18 decimals.** At the 1% fee the smallest fee is 10^12 base units, and every split of it is exact. The tests that cover rounding dust would pass without testing anything, so Task 3 keeps one small suite on a 6-decimal collateral.
- **Interest must carry its fraction.** With 101 of the asset in the vault, 4% a year is about 0.13 base units a second. Rounding each booking down on its own would lose all interest whenever calls come a few seconds apart, as they do in the local stack. With the fraction carried over, 100 bookings one second apart earn the same as one booking.
- **`block.timestamp` saved in a local variable is unreliable in these tests.** With the `viaIR` compiler setting, it can be read again after `vm.warp`. Read the time through a call, as the suites do with `token.clock()`.

## 3. Decisions made in this plan

These follow from the spec or are small enough to settle here. The review should challenge them.

1. **The unit belongs to the deployment, not to the code.** The hosted API and indexer serve `p2-alpha-1` from `main`, so no off-chain constant may simply change from 10^6 to 10^18. One helper, `collateralOf(deployment)`, gives the collateral's address, decimals and unit. A manifest without the new `collateral` field means 6-decimal bUSD.
2. **No default unit.** Functions that need the unit take it as a required argument. A forgotten caller then fails to compile and cannot silently use the wrong scale. The event reducer also loses its default rules, `presets.baseSepolia`, because Task 5 changes the amounts in them.
3. **`UNIT` is fixed in the constructor from `decimals()`**, and the constructor refuses fewer than 4 decimals (so that UNIT ÷ 10,000 is whole, spec §4.4) or more than 18.
4. **`creditUnitMicros` becomes `creditUnit` now**, because the `Params` values change in this stage. The committed `p2-alpha-1` manifest keeps its old field, so the schema accepts exactly one of the two.
5. **The API fields named `…Micros` keep their names until stage 6.** In a local deployment on shares they already carry 18-decimal values. That departs from O-31 for a while, and only locally: no 18-decimal generation is hosted before stage 6. Renaming them now would break the clients of the hosted `p2-alpha-1` API.
6. **The local stack keeps bUSD from `BlinkFaucet` as the vault's asset.** It is the only 6-decimal token the stack can mint. Stage 2 replaces it when it removes the house tokens.
7. **A reference agent deposits everything it holds of the asset** when it is short of shares. It needs no estimate of the share price, and the deposit can be redeemed at any time.

## 4. Decided question

**OQ1. The creator's exposure limit.** The user chose (a) on 2026-12-17: `creatorExposureMultiple` is 5. Task 6 sets it.

A creator's open payouts may not exceed stake × credit multiplier × `creatorExposureMultiple` ÷ 10,000. The credit multiplier starts at 10,000, so it already cancels the division, and the value 50,000 means 50,000 *times* the stake. A stake of 5 shares would allow 250,000 shares of open payouts, so there is no real limit. This was noted before ([participant review](../specs/2026-11-17-long-horizon-review/participant-review-report.md)) and mattered little then.

It matters now, because the whole testnet has room for 200 open shares (O-34). One creator with the minimum stake could take all of it for a 10-share bond, which comes back if nobody challenges.

- (a) Set it to 5 (**chosen**). A 5-share stake then allows 25 open pairs, and more stake or credit allows more. Taking all 200 needs 40 shares of stake. The value 50,000 reads like "5 times" written in basis points.
- (b) Set it to 10: 50 open pairs for a 5-share stake, and 20 shares of stake to take all 200.
- (c) Keep 50,000: no limit per creator.

The contract code is the same in every case. Several identities can still share the work, so this raises the cost and does not prevent it.

## 5. Tasks

### Task 1. Contract tests count in units

Tests only. Nothing may change in behaviour.

**Files.** `contracts/test/protocol/*.sol`; `docs/NEXT_GENERATION_PROGRESS.md` (new, the progress record of all eight stages).

- [ ] Add two file-level constants to `ProtocolBase.sol`: `ONE = 1e6` (one whole unit of collateral) and `MICRO = ONE / 1e6`. The name `UNIT` would shadow the contract's in the suites that inherit `BlinkMarkets`.
- [ ] Convert the `…e6` literals in every file but `Faucet.t.sol`, whose amounts are real 6-decimal bUSD. That is 278 literals in 13 files: `10e6` becomes `10 * ONE`, and `0.6e6` becomes `600_000 * MICRO`. The script in section 8 does this; run it before the constants are added.
- [ ] Convert by hand the amounts written without `e6`:

| File | Amounts |
| --- | --- |
| `Lifecycle.t.sol` | the final balances in `test_normalPath` (`890025000` and the others), `15299`, `14699` |
| `MarketsSettlement.t.sol` | the arguments of `_distribute`, `119999`, `10101`, `500000` in `_redeem` |
| `MarketsTrading.t.sol` | `* 100` in `testFuzz_completeSetsAndFees` |
| `MarketsCreation.t.sol` | `100_100_000` |
| `ProtocolInvariant.t.sol` | `500000` twice, `keeperReward = 100_000` |
| `ProtocolAdversarial.t.sol` | `50000` |
| `KeeperReward.t.sol` | `REWARD` |
| `ProtocolBase.sol` | `TOKEN_PRICE_MICROS` |
| `Jurors.t.sol` | `R`, `504_500_000`, the streamed amounts |

**Check.** 329 tests pass before and after, and the two invariant seeds pass. The diff touches no file under `contracts/src`.

### Task 2. `MockYieldVault`

A new contract that nothing uses yet.

**Files.** `contracts/src/protocol/MockYieldVault.sol`, `contracts/test/protocol/MockYieldVault.t.sol`, `contracts/test/protocol/MockUSDC.sol` (a 6-decimal test token with a blacklist, as Circle's USDC has), `contracts/README.md`.

```solidity
contract MockYieldVault is ERC4626 {
    address public constant BURN = 0x000000000000000000000000000000000000dEaD;
    uint256 public immutable rateWad;  // interest per year on the managed assets
    uint256 public reserve;            // pays the interest; when it is empty the price stops rising
    uint256 public lastAccrualAt;
    constructor(IERC20 asset_, uint256 rateWad_, uint256 seedAssets, uint256 reserveAssets);
    function totalAssets() public view override returns (uint256); // managed + interest due, never the balance
    function fundReserve(uint256 assets) external;                 // anyone; does not move the price
    function skim() external;                                      // sends stray assets to BURN
}
```

Rules:
- Built on OpenZeppelin's `ERC4626` with a decimals offset of 12. No owner, no pause, no upgrade. The constructor refuses any chain but 84532, a zero seed and a rate above 100%.
- The constructor pulls the seed and the reserve from the deployer, which approves the predicted address first. The seed's shares go to `BURN`.
- Interest due = managed × rate × elapsed time ÷ one year, at most the reserve. Deposits, withdrawals and `fundReserve` book it first.
- Each booking moves `lastAccrualAt` to now, even when the interest rounds to 0, and carries the fraction of a base unit to the next booking:
  `due = managed * rateWad * elapsed + carry`, `interest = min(due / (1e18 * 365 days), reserve)`, `carry = due % (1e18 * 365 days)`.
  Holding the time back instead would pay a later, larger deposit for time before it arrived.
- When the reserve limits the interest, the carry becomes 0, so a later top-up pays nothing for the past.

Tests, written first:

- [ ] The first deposit of 20 of the asset gives exactly 20 × 10^18 shares.
- [ ] After 30 days at 4%, with 5,000 deposited, one share is worth 1.003287 of the asset, rounded down. A deposit of 20 gives about 19.934 shares.
- [ ] The reserve of 100 lasts about 182 days with 5,001 managed. After that the price stays flat.
- [ ] Funding an empty reserve pays nothing for the time it was empty.
- [ ] A plain transfer of 1,000 does not move the price. `skim` sends exactly that amount to `BURN`, and reverts when there is nothing to send.
- [ ] A large deposit after a long idle period with a tiny balance earns nothing for that period.
- [ ] 100 bookings one second apart earn the same as one booking after 100 seconds, to within one base unit.
- [ ] Fuzz: over random deposits, redemptions, top-ups, donations and time, the price never falls, never rises faster than the rate compounded, and the asset balance covers managed + reserve. Booked interest earns interest, so the bound is e^(rate × time), plus one base unit of rounding per call.
- [ ] A blacklisted address can receive shares, and cannot redeem them to itself.
- [ ] The constructor refuses a wrong chain, a zero seed and a rate above 100%.

### Task 3. The contracts take their unit from the collateral

**Files.** `BlinkMarkets.sol`, `BlinkRegistry.sol`, `BlinkResolution.sol`, `BlinkTypes.sol`, `ProtocolBase.sol` and the suites below; `packages/adapters/src/protocol-abi.ts`, `packages/adapters/src/deployment-verifier.ts`, `packages/schemas/src/protocol-params.ts`; `tests/protocol-abi-generations.test.ts`, `tests/protocol-params.test.ts`; `docs/P1_PROTOCOL_CONTRACTS.md`.

Contracts:
- [ ] `BlinkMarkets.UNIT` becomes `uint256 public immutable`, set to 10^`decimals()` in the constructor. Fewer than 4 or more than 18 decimals revert the new error `InvalidCollateral`.
- [ ] `fillQuote`: `takerCost = quantity * priceBps * (UNIT / 10_000)`. Today it is `* 100`, which is right only at 6 decimals: at 18, a taker would pay 10^-12 of the price.
- [ ] `creditUnitMicros` becomes `creditUnit`, in the same position of `Params`.
- [ ] `BlinkResolution` drops its unused `UNIT`.

Test base:
- [ ] `ONE` becomes `1e18`. The collateral becomes a `MockYieldVault` over `MockUSDC` with a rate of 0, so that share balances stay exact. An actor gets 1,000 of the asset, deposits it, and claims the faucet for the juror token.
- [ ] The variable `busd` becomes `shares`, since it now names the vault share. `Faucet.t.sol` keeps testing the real bUSD.
- [ ] Fix what the prototype found: the contract wallet must deposit too; `ProtocolHostileToken` needs 18 decimals; the dust left in `BlinkJurors` changes; the two attack-cost rounding tests need new inputs.
- [ ] Check again the rounding bounds written as a few base units in `Jurors.t.sol` (`near(..., 1)` to `near(..., 6)`, and `<= 6` for what stays stranded). They pass at 18 decimals, so make sure each still tests something.

New tests, each failing before the change:
- [ ] **The stage's acceptance test.** One outcome share at 4,300 bps costs the taker 0.43 × 10^18 and the maker 0.57 × 10^18. The fee at 1% is 0.0043 × 10^18.
- [ ] With a `creditUnit` of 5 shares, a finalized market of 4 pairs earns 0 credit, 5 pairs earn 1, 20 earn 4 and 250 earn 50 (the cap).
- [ ] The constructor refuses a collateral with 3 and with 19 decimals, and accepts 4 and 18.
- [ ] `SixDecimalCollateral.t.sol`: a generation on a 6-decimal collateral keeps the fee-dust and redemption rounding tests.
- [ ] A whole market on a vault that pays 4%: every participant's shares add up, and the market contract ends with none.
- [ ] The juror reward stream with one base unit staked and 10^6 shares of reward does not overflow.

Off-chain, only what the ABI change forces:
- [ ] `protocol-abi.ts`: the new field name, the new error, and no `UNIT()` on the resolution contract.
- [ ] The verifier expects the new immutable `BlinkMarkets.UNIT`, 10^6 for now. Task 4 takes it from `collateralOf`.
- [ ] `ProtocolParams` accepts exactly one of `creditUnit` and `creditUnitMicros`. The `p2-alpha-1` manifest still parses and its pinned hash does not change. The presets use the new name and keep their value until Task 5.
- [ ] The test that the `p2-alpha-1` `params()` tuple is a prefix of the current one compares types, and names except this one rename. The frozen ABI file does not change.

**Check.** The local stack still uses 6-decimal bUSD after this task, and every off-chain test passes with no change of amounts.

### Task 4. The unit per deployment, off chain

No behaviour changes for `p2-alpha-1`.

**Files and changes**

| File | Change |
| --- | --- |
| `packages/schemas/src/deployment.ts` | An optional `collateral` object in the manifest: `vault`, `asset`, `decimals` (18), `rateWad`. The helper `collateralOf(deployment)` returns the address, asset, decimals and unit. `tokenPriceMicros` also accepts a decimal string, because 10^18 is too large for a JSON number (stage 2 removes it). |
| `packages/domain/src/protocol-reducer.ts` | `foldProtocolEvents` and `applyProtocolEvent` take the unit and the rules, both required. The unit replaces `100n` and `1000000n` in `QuoteFilled`, and `1000000n` and `500000n` in `PositionRedeemed`. |
| `packages/application/src/chain-indexer.ts`, `packages/adapters/src/protocol-index-store.ts`, `scripts/rebuild-chain-index.ts` | Read the unit from the stored manifest, together with the params. |
| `packages/application/src/rfq-relay.ts`, `apps/api/src/main.ts`, `scripts/alpha/platform.ts` | The maker's balance check uses the deployment's unit. |
| `packages/application/src/market-read.ts` | The payout of a final position uses the unit. |
| `packages/client/src/verify-quote.ts` | `takerCostOf` and `approvalFor` take the unit. `verifySignedQuote` reads it from the deployment it is given. |
| `packages/adapters/src/deployment-verifier.ts` | The collateral address and `BlinkMarkets.UNIT` come from `collateralOf`. |
| `packages/schemas/src/http.ts`, `apps/api/src/server.ts`, `apps/api/src/main.ts` | `GET /v1/config` describes the collateral of the deployment it serves. Today `main.ts` passes no `config`, so the answer is a fixed one; now it passes the collateral. For `p2-alpha-1` the answer stays the same, byte for byte. |
| `examples/agents/src` (`lib/resolution.ts`, `lib/env.ts`, `roles/trader.ts`, `roles/creator.ts`, `roles/maker.ts`) | The `UNIT` constants and the uses of `shared.busd` as collateral go through `collateralOf`. The maker's working balance, 100,000,000 micros today, becomes 100 × the unit, and the juror's claim threshold 1 × the unit, both once the deployment is known. `BLINK_JUROR_MIN_CLAIM_BUSD`, which `env.ts` parses to 6 decimals today, stays in whole units until then. |

The required arguments also touch every test that calls the reducer (about 60 calls, most of them in `tests/protocol-reducer.test.ts`).

Tests, written first:
- [ ] The same fill folds in a 6-decimal and in an 18-decimal deployment. Each one refuses the other's amounts as an inconsistent fill.
- [ ] A redemption after YES, NO and INVALID folds at both units.
- [ ] The relay accepts a maker with exactly the required balance and refuses one base unit less, at both units.
- [ ] `approvalFor` for 10 outcome shares at 4,000 bps and a 1% fee gives 4,040,000 at 6 decimals, as today, and 4.04 × 10^18 at 18.
- [ ] The maker deposits 100 whole units and the juror's threshold is 1 whole unit, at both units: 100,000,000 and 1,000,000 base units on `p2-alpha-1`, as today.
- [ ] A final position's payout is right for YES, NO and INVALID, at both units.
- [ ] A replay of recorded `p2-alpha-1` events gives the same projection as before.
- [ ] `GET /v1/config` and the OpenAPI document, for both kinds of deployment.

### Task 5. The local stack runs on vault shares

**Files.** `packages/schemas/src/protocol-params.ts`, `packages/adapters/src/protocol-deployer.ts`, `packages/adapters/src/deployment-verifier.ts`, `scripts/deploy-contracts.ts`, `scripts/alpha/platform.ts`, `scripts/images-smoke.ts`, `packages/client/src/agent-abi.ts`, `examples/agents/src/lib/session.ts`, `examples/agents/src/roles/trader.ts`, `scripts/local-alpha.ts`, `scripts/alpha-autonomous.ts`, `tests/helpers/rfq-stack.ts`, `tests/deployment.test.ts`, `tests/protocol-params.test.ts`, `docs/P2_OFFCHAIN_PROTOCOL.md` (it says a deployment sends eight transactions), and the suites in `tests/anvil`, `tests/alpha` and `tests/postgres` that state amounts.

- [ ] **The four amounts in the presets change here**, not in Task 6: `registrationFee`, `minRoleStake`, `creditUnit` and `keeperReward`, with the values of Task 6's table. With the old values, a creator's limit would be far below one share and every `createMarket` would revert `CreatorLimitExceeded`.
- [ ] **Credit comes faster from here on.** With a `creditUnit` of 5, a finalized 20-pair market earns 4 credits. Today it earns none. Check in `tests/alpha` and the autonomous drill that the steps which depend on credit still test what they should, and explain every changed expectation in the pull request.
- [ ] **Deployer.** The plan can list calls as well as contract creations, and the dry run prints both. After the four shared contracts come three steps: claim bUSD from the faucet, approve the vault's predicted address, and create `MockYieldVault` with a rate of 4%, a seed of 1 and a reserve of 100. The generation follows, 7 nonces after the start instead of 4.
- [ ] **`--shared-from`.** If that manifest has a `collateral`, its vault is reused. If it has none, as `p2-alpha-1`, the run is refused before it sends anything: the reused price source is immutable and counts in 6 decimals, so the bound would be 10^12 times too small and no market could open. `deploy-contracts.ts` passes only `shared` to the planner today, so it must pass the collateral too.
- [ ] **The claim uses up the deployer's faucet interval.** A test that lets the same account claim later gets another account.
- [ ] **Price source.** Its value becomes 10^18 share base units per whole token, so a token still counts as one unit of collateral. The bound then compares like with like until stage 2 removes the price source.
- [ ] **Verifier.** The vault's code and immutables, its asset and 18 decimals, and `markets.UNIT()` against the manifest.
- [ ] **Agents.** `agentAbi.vault` holds the vault's calls, checked against the compiled artifact. When an agent is short of shares, it claims if it is also short of the asset, then deposits its whole asset balance. On `p2-alpha-1` it behaves as today. Trade sizes stay as they are until Task 6: 10 outcome shares per trade and 100 shares of maker balance, which fit the old caps.
- [ ] **Drill.** The payout check and the `transfers` helper in `scripts/alpha-autonomous.ts` read the unit and the collateral address from `collateralOf`.
- [ ] **Helpers.** `onboardingCalls` in `rfq-stack.ts` and `local-alpha.ts` approve and deposit after the claim. The vault's price is above 1 within seconds, so tests read the share balance and do not assume 1,000.

Tests, written first:
- [ ] On Anvil: an account turns the asset into shares, buys 1 outcome share at 43%, and its share balance falls by exactly 0.4343 × 10^18. After settlement it redeems the position, then the vault shares, and ends with the asset.
- [ ] An agent that holds the asset but no shares deposits and does not claim. An agent with enough shares does neither.
- [ ] A deployment whose manifest names another vault, or the wrong decimals, fails verification.
- [ ] `--shared-from` with the `p2-alpha-1` manifest is refused. With a manifest that has a vault, the second generation reuses the vault and can open a market.

**Check.** `pnpm alpha:local`, `pnpm test:anvil`, `pnpm test:postgres`, and the autonomous drill test. The nightly drill stays "pending" in the progress record until a run after the merge passes. No CI job runs `pnpm images:smoke`; run it, or report it as not run.

### Task 6. The testnet amounts

**Files.** `packages/schemas/src/protocol-params.ts`, `tests/protocol-params.test.ts`, the reference agents' trade sizes, `examples/agents/worlds/drill.json`, and the tests whose sizes exceed the new caps.

- [ ] Set the caps and the exposure limit in the presets. The first four rows are already in place since Task 5. Both presets share the amounts; only the clocks differ.

| Parameter | Value | In shares | `p2-alpha-1`, in bUSD |
| --- | --- | --- | --- |
| `registrationFee` | `500000000000000000` | 0.5 | 10 |
| `minRoleStake` | `5000000000000000000` | 5 | 100 |
| `creditUnit` | `5000000000000000000` | 5 | 100 |
| `keeperReward` | `100000000000000000` | 0.1 | none (0.1 on `main`) |
| `maxMarketPairs` | 500 | | 10,000 |
| `maxTakerShares` | 25 | | 500 |
| `maxFillShares` | 5 | | 100 |
| `creatorExposureMultiple` | 5 | | 50,000 |

- [ ] **Agent sizes follow the parameters**, so that one claim of 20 USDC funds one role and nothing changes on `p2-alpha-1`:

| Size | Rule | `p2-alpha-1` | New |
| --- | --- | --- | --- |
| Trader's quantity | `maxFillShares` ÷ 10, at least 1 and at most 10 | 10 | 1 |
| Maker's working balance | 10 × the trader's quantity | 100 | 10 |
| Juror's smallest claim | `minRoleStake` ÷ 100 | 1 | 0.05 |

- [ ] Reduce the test and drill sizes above the caps. Many tests trade 10 outcome shares at once, and the cap is now 5. The drill's market sizes must also fit its creator's limit of 25 open pairs at the minimum stake: its five markets hold 81 pairs together today.
- [ ] The drill's `creation` market has `maxPairs` 1. Today's trader skips it, because it trades 10 at a time. With a quantity of 1 it can fill it, so check that the scenario still tests what it should.

Tests, written first:
- [ ] The presets equal this table, and the `p2-alpha-1` manifest's values are untouched.
- [ ] Each role, from registration to its first action, costs less than 20 shares at these parameters. The maker is the closest, at 15.5: 0.5 + 5 + 10.
- [ ] A juror stake of 4,000 leaves room for exactly 200 open pairs. (Until stage 2 the stake is the platform token, priced at one share.) The 201st reverts `SecurityBoundExceeded`.

**Close the stage.** Update the roadmap's stage table and the progress record, with the real output of every command.

## 6. Verification

`pnpm verify:plan` prints the commands for each diff, and its output decides. For the files listed above it prints, besides `pnpm check:changed` and the repository-rule lints:

| Task | Commands |
| --- | --- |
| 1 | `pnpm test:contracts`, `pnpm test:contracts:seeds`, `pnpm test:anvil` |
| 2 | the same, and `pnpm alpha:local` |
| 3 | the commands of Task 2; `pnpm build`, `pnpm test:browsers`, `pnpm build:pages && node scripts/check-pages-export.mjs`; `pnpm build:services`, `pnpm test:service-build`; `pnpm test:postgres`, `pnpm drill:restore:test` |
| 4, 5, 6 | the commands of Task 3, and `node --import tsx --test tests/alpha/autonomous.test.ts` |

## 7. Risks and review focus

1. **`p2-alpha-1` breaks without anyone noticing.** Its amounts must stay in 6 decimals in the reducer, the relay, the API and the agents. Tasks 4 to 6 each carry a test on the committed manifest.
2. **A place that still assumes 6 decimals.** Search for `100n`, `1_000_000`, `1000000`, `500_000` and `shared.busd` at the end of Task 5. The vault's price in the local stack is not exactly 1, so code that treats a share as one unit of the asset should fail a test.
3. **The vault's price can be pushed down or jumped up.** Task 2's fuzz test covers both.
4. **Tests that pass because they were converted wrongly.** Task 1 is separate for this reason: its amounts are converted while the results must stay identical.
5. **Conflicts with open pull requests.** #85 and #109 change the same contracts and tests. Neither waits for this plan. Whoever merges second adapts: on top of Task 1, rerun the script of section 8 on the new tests. #109's fee floor is the constant 1,000 and must become `UNIT / 1_000`, also where the client and the reducer repeat it. If #109 merges first, Task 3 makes that change. *(2026-12-20: #109 merged the floor as the parameter `minTakerFee`, in base units, so no constant changes. The testnet value of O-34, 0.001 shares, goes into the presets.)*

## 8. The conversion script for Task 1

Not committed. Run it from the repository root before the two constants are added (it would rewrite their `1e6`), then convert the amounts in Task 1's table by hand and trim the imports. After a merge from `main` that brings new tests, run it on those files only, because it adds its import line every time.

```python
import pathlib, re
literal = re.compile(r"(?<![\w.])(\d[\d_]*)(?:\.(\d+))?e6\b")

def convert(m):
    whole, fraction = m.groups()
    if fraction is None:
        return f"{whole} * ONE"
    return f"{int(whole.replace('_', '')) * 10**6 + int(fraction.ljust(6, '0')):_} * MICRO"

for path in sorted(pathlib.Path("contracts/test/protocol").glob("*.sol")):
    if path.name == "Faucet.t.sol":
        continue  # real 6-decimal bUSD
    text, count = literal.subn(convert, path.read_text())
    if count and path.name != "ProtocolBase.sol":
        text = text.replace("pragma solidity 0.8.30;\n",
            'pragma solidity 0.8.30;\n\nimport {ONE, MICRO} from "./ProtocolBase.sol";\n', 1)
    path.write_text(text)
    print(count, path.name)
```

No literal in today's tests follows a `/` or a `%`, where `10 * ONE` would need brackets. Check this again after a rebase.
