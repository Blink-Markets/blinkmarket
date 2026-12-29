# Next generation, stage 2: stake and bound. Implementation plan

**Goal.** Jurors stake vault shares, the same token the markets pay in, and the security bound compares shares with shares. The platform token, its price source, the faucet, the test bUSD and the governor leave the next generation. `p2-alpha-1` keeps working from the same code.

**Done when** (from the [roadmap](../../ROADMAP.md)): the bound is the same at any share price, and stake can never be paid out as a reward.

**Source.** The [design spec](../specs/2026-11-23-next-generation-design.md): §4.5 and the decisions O-31, O-32, O-37 and O-38 in §2.2. Issues #81, #93 and the contract side of #64, item 8.

**How to run it.** One task, one pull request, in order, stacked on stage 1 (#124). They stay drafts until the user says that the open issues are dealt with (recorded in `docs/NEXT_GENERATION_PROGRESS.md`, which comes with stage 1). Roles, briefs and review rounds follow [AGENT_PROCESS.md](../../AGENT_PROCESS.md). An Opus reviewer takes Tasks 4 and 5.

**Plain terms used below.**
- **Share**: the vault's 18-decimal token, the collateral of the new generation.
- **Asset**: the 6-decimal token inside the vault. Circle's testnet USDC on the testnet, a mock in the local stack.
- **House contracts**: `BlinkToken`, `FixedPriceSource`, `BlinkFaucet`, `BlinkTestUSD` and `BlinkGovernor`.
- **Attack cost**: the stake that can carry a level-0 vote, just over half of the level-0 quorum. With a 20% quorum it is a tenth of all stake.
- **Bound**: open payouts × `securityMultipleBps` ≤ attack cost × 10,000. With 4,000 shares staked, 200 pairs may be open.

---

## 1. Scope

**In scope**
- `BlinkJurors` on one token, with balance checks that count stakes and rewards together.
- `GenerationAddresses` without the token and the price source.
- The manifest, deployer, verifier, SDK, agents, local stack and drill without the house contracts.
- The ABIs of the house contracts frozen for `p2-alpha-1`.

**Out of scope**
- Slashed stake that nobody can claim (O-36) and the renames of contract fields: stage 3. `attackCostMicros` is renamed there too, so that clients handle the new names once.
- Bounties in the bound: stage 4. Until then the bound counts `openPayoutTotal`.
- The Safe's signature on the manifest (O-38), Circle's USDC in a real deployment, and the simulation with the new parameters (`packages/mechanism-model` keeps its price argument): stage 8.
- The SDK's deposit helper, new API field names, the website and the guides: stage 6.
- Any deployment.

## 2. What was measured first

A throwaway prototype changed the contracts and the test base. It is not merged.

| Question | Result |
| --- | --- |
| Is the hazard of O-32 real? | Yes. With today's check, `notifyReward` accepts 500 shares that nobody sent while 1,000 shares are staked. With the new check it reverts. |
| Do the contracts shrink? | `BlinkJurors` 11,592 to 11,347 bytes, `BlinkRegistry` 8,999 to 8,799. `BlinkMarkets` and `BlinkResolution` change by about 40 bytes. |
| What breaks in the contract tests? | Without the suites of the faucet (7 tests) and the governor (8), 314 of 341 pass and 27 fail. Most failures are balance expectations that now see stake and collateral in one token, or fixtures that claim from the faucet. The invariant suite passes. The 27 were not all examined one by one. |
| What else do the tests lean on? | They call `token.clock()` 304 times as a clock. That function goes away with the platform token. |

Facts read from the code:

- **The database accepts only the manifest schema `blink.deployment/2`** (migration 0027). A new schema name would need a migration.
- **Only four `p2-alpha-1` ABIs are frozen.** The verifier, the indexer's log reader and the transaction tracker read its faucet, token, price source and governor with the current ABI module. Deleting those contracts first would break the hosted services.
- **`p2-alpha-1` can already not be fully verified from `main`**, because its contracts changed. [DEVELOPMENT.md](../../DEVELOPMENT.md) says to verify it from its release commit. Removing the sources does not change that.

## 3. Decisions made in this plan

The review should challenge them.

1. **One manifest schema with two exact shapes.** `blink.deployment/2` accepts either the *house* shape (today's fields, no `collateral`) or the *vault* shape: `shared` holds only `anchor`, `collateral` is required, and `governor`, `tokenPriceMicros` and the other shared slots are refused. No migration is needed, and the type tells the two apart. The parser picks the shape by whether `collateral` is present and then parses that shape alone, so that an error still names the wrong field. The mixed shape of stage 1 was never deployed, so it goes.
2. **Freeze first, then remove.** Task 2 freezes the house ABIs and routes every reader through `protocolAbiFor`. Only Task 5 deletes the sources.
3. **The mock asset is a contract of its own.** `MockUSDC` moves to `contracts/src/testing/`, so that the local stack can deploy its compiled artifact. The deployer never creates it. It takes the asset's address as an input, and for the preset `base-sepolia` that must be Circle's USDC.
4. **The deployer pays the seed and the reserve** (101 of the asset) from its own balance, checked before anything is sent. A fresh deployment has 7 transactions: anchor, approve, vault, and the four generation contracts.
5. **A juror agent stakes a set amount.** Today it stakes every platform token it holds. With one token that would also take the money for its other costs. `BLINK_JUROR_STAKE` gives the amount in whole shares, default 10. One claim of 20 USDC then funds a juror, or a juror with one more role (0.5 + 5 + 10 = 15.5). With two more roles it takes 20.5, so a second claim; the agents' README says so. The default is not sized for market room: each open pair needs 20 staked shares, so one juror on it leaves room for no market. Even 20 would not fit one claim with the fee (20.5), so the default stays and the README says how much stake a number of pairs needs (added 2026-12-28, from the review of #149). On `p2-alpha-1` it still stakes all its platform tokens.
6. **Agents do not claim on a vault deployment.** An agent that is short of shares deposits its asset. If it has too little, it stops with `INSUFFICIENT_FUNDS`, the amount it lacks and the address to fund. Circle's faucet is a web page, which an agent cannot use.
7. **The test fixtures keep their capacity by a smaller security multiple.** They value a token at 5 shares today. At 1 to 1, `securityMultipleBps` 4,000 in `ProtocolBase.defaultParams()` gives the same room without changing the stakes that carry vote weights. The presets keep 20,000, and one suite runs with it.

No question blocks the start.

## 4. Tasks

### Task 1. The contract tests stop leaning on the platform token

Tests only. No behaviour changes.

**Files.** `contracts/test/protocol/*.sol`.

- [ ] A `Clock` helper in `ProtocolBase.sol` replaces the 304 uses of `token.clock()`. It must stay an external call (stage 1 plan, section 2).
- [ ] `ProtocolBase.sol` gets the name `stakeToken`. The suites' direct calls on the juror's token (about 70 `approve`, `balanceOf` and `transfer`) go through it. Task 4 points it at the shares.
- [ ] One helper funds an actor with stake and one with collateral. No suite but `Faucet.t.sol` and `Governor.t.sol` calls the faucet itself. Task 4 then changes the helpers and the expected balances, not every call.

**Check.** The same number of contract tests passes before and after. Nothing under `contracts/src` changes.

### Task 2. Freeze the house contracts' ABIs

**Files.** `packages/adapters/src/protocol-abi-p2-alpha-1.ts`, `protocol-abi-generations.ts`, `deployment-verifier.ts`, `protocol-log-reader.ts`, `tx-receipt-reader.ts`; `packages/client/src/agent-abi.ts`; `tests/protocol-abi-generations.test.ts`, `tests/client-agent-kit.test.ts`; `docs/DEVELOPMENT.md`.

- [ ] Add the faucet, token, test bUSD, price source, governor and anchor as the solc JSON that matches the `abiHash` of each in the committed manifest. All six current artifacts still match, so they can be taken from `main`.
- [ ] `ProtocolContractName` has no key for `BlinkTestUSD` today, whose `minter()` is read with the token's ABI. Add one.
- [ ] `protocolAbiFor` picks each by its hash, like the four generation contracts. Every read of a house contract goes through it.
- [ ] The tests that compare the agents' faucet and token calls with compiled artifacts compare them with the frozen ABIs.

Tests, written first:
- [ ] Every contract in the `p2-alpha-1` manifest resolves to an ABI whose hash equals the manifest's.
- [ ] With the house entries taken out of the current module, the log reader, the transaction tracker and the verifier's link checks still work for `p2-alpha-1`.

### Task 3. The manifest's two shapes

**Files.** `packages/schemas/src/deployment.ts` and every reader of `shared`, `governor` and `tokenPriceMicros`: `packages/adapters/src/protocol-deployer.ts` (it uses `ProtocolDeployment.shape`, which a union does not have, and reads the three fields of a reused manifest), the verifier, log reader and transaction tracker in `packages/adapters`, `packages/application/src/tx-tracking.ts`, `apps/api/src/main.ts`, `examples/agents`, `scripts`.

- [ ] The union of decision 1, and a helper that tells the shapes apart. `collateralOf` works on both: the house shape has `collateral?: undefined`.
- [ ] Each reader handles the vault shape: no faucet to track, no governor or faucet events to read, and the house checks of the verifier only for the house shape.
- [ ] State the rollout order in the pull request: the hosted services must run this code before anyone registers a vault manifest.
- [ ] The stage 1 deployer still writes the mixed shape, and its type narrows to it. Until Task 5 replaces it, the schema accepts that as a third, temporary shape, marked as such. Until then the parser picks in three steps: no `collateral` is the house shape, `collateral` with `shared.faucet` is the mixed shape, and `collateral` without it is the vault shape. Task 5 removes the mixed shape, and the rule of decision 1 holds.

Tests, written first:
- [ ] The `p2-alpha-1` manifest parses to the same value, with the same hash, and `/v1/deployment` answers the same bytes.
- [ ] A mixed manifest from the stage 1 deployer still parses.
- [ ] A vault manifest with one house field, `shared.faucet` included, and a house manifest without one are refused, and the error names a field.
- [ ] A vault manifest is stored in and read from PostgreSQL.
- [ ] The log reader and the tracker work on a vault manifest.
- [ ] A wrong field in either shape is named in the error.

### Task 4. Jurors stake shares

The contract change of this stage. The deployer must change with it, because the constructors change.

**Files.** `BlinkJurors.sol`, `BlinkRegistry.sol`, `BlinkTypes.sol`, `interfaces/IBlinkJurors.sol` and the suites; `protocol-abi.ts`, `protocol-deployer.ts`, `deployment-verifier.ts`; `examples/agents/src/lib/session.ts`, `lib/env.ts`; `tests/helpers`, `scripts/local-alpha.ts`, `scripts/alpha-autonomous.ts`, the Anvil suites that stake, `tests/alpha/local-alpha.test.ts` and `tests/cdp/cdp-wallet.test.ts` (it needs credentials and has no CI job: report it as not run); `docs/P1_PROTOCOL_CONTRACTS.md`.

Contracts:
- [ ] `BlinkJurors` holds one token. Stakes, withdrawals, slashes and rewards all move `collateral`. `token` and `priceSource` go from its constructor, from `BlinkRegistry` and from `GenerationAddresses`.
- [ ] `attackCostMicros() = totalStaked * quorumBps[0] / (10_000 * 2)`, in shares, rounded down once.
- [ ] `notifyReward` requires `balance >= totalStaked + totalPending + undistributedSlashed + rewardsOwed + amount`. The contract's comment states the one solvency rule: the balance covers these four sums.
- [ ] `notifyReward(busdAmount)` and `reward(tokenAmount)` both take `amount` (spec §4.5).
- [ ] Check every other path that pays out (`claimRewards`, `withdrawUnstaked`, `slash`, `reward`, the treasury's forfeits) against that rule.

Contract tests, each failing before the change:
- [ ] **Stake is never reward money.** `notifyReward` without funding reverts `RewardNotFunded` while there is stake, while there is only a pending unstake, and while there is only slashed stake.
- [ ] After every juror has claimed, unstaked and withdrawn, each has its full stake and its share of the rewards. What stays is the slashed stake and rounding dust.
- [ ] **The bound is the same at any share price.** On a vault that pays 4%, the pair that fits and the pair that does not are the same on day 0, after 180 days and after a donation to the vault.
- [ ] 4,000 shares staked leave room for 200 pairs at the presets' 20,000.
- [ ] The invariant suite checks the solvency rule after every call, with stakes, slashes and reward claims among its random calls.
- [ ] **A funded `notifyReward` never reverts.** The stricter check would otherwise turn any error in the sums into a market that cannot finalize. The invariant suite funds and notifies at random points.
- [ ] A recorded manual run, not a test in the suite: faults put in one at a time, each caught: leave out each of the four sums; pay a claim without lowering `rewardsOwed`; leave the price factor in the attack cost.

Off chain:
- [ ] **Nothing is imported (O-37).** The deployer reads a previous registry's `addresses()` with the current ABI, and the tuple loses two fields here, so the registry of `p2-alpha-1` would be read wrongly: its price source would pass as the treasury. Decoding does not notice this, because extra words are ignored. So the deployer makes a raw call and refuses, before it sends anything, unless the answer is exactly 7 words (224 bytes). This replaces its comparison of the previous token and price source. Tests: that refusal, and `previousRegistry: null` in a fresh manifest.
- [ ] The deployer passes the new address tuple. The house contracts are still deployed, unused, until Task 5.
- [ ] **Which token a juror stakes** depends on `collateral` alone: shares when the manifest has it, `shared.token` when it does not. The manifest of this task still has both, so a test uses exactly that one.
- [ ] The juror agent stakes `BLINK_JUROR_STAKE` (decision 5) after the fee and its role stakes, and tops up to it after a restart, never above. A test covers an agent that is juror and trader at once.
- [ ] The drill's jurors stake enough for its open pairs: 25 pairs need 500 shares.

### Task 5. The house contracts go

**Files.** Delete `BlinkToken.sol`, `FixedPriceSource.sol`, `BlinkFaucet.sol`, `BlinkTestUSD.sol`, `BlinkGovernor.sol`, their interfaces and suites. Change `contracts/src/testing/MockUSDC.sol` (moved), `scripts/check-contracts.mjs`, `protocol-abi.ts`, `protocol-deployer.ts`, `deployment-verifier.ts`, `scripts/deploy-contracts.ts`, `scripts/alpha/platform.ts`, `scripts/local-alpha.ts`, `scripts/images-smoke.ts`, `packages/schemas` (the temporary shape, `governorDefaults`, `TEST_TOKEN_PRICE_MICROS`), `examples/agents/src/lib/session.ts`, `tests/helpers`, the Anvil, alpha and PostgreSQL suites, `tests/protocol-artifacts.test.ts` (it asserts that the faucet's artifact exists), `deployments/base-sepolia/manifest.template.json`, `contracts/README.md`, `docs/OPERATIONS.md`, `docs/P2_OFFCHAIN_PROTOCOL.md`.

- [ ] **Before deleting a file, show that nothing that serves `p2-alpha-1` needs its source or its artifact.** Task 2's test with the entries taken out is the base.
- [ ] **Deployer.** `--asset <address>` is required for a new vault. Before sending anything it checks that the asset has code and 6 decimals, and that the deployer holds the seed and the reserve. For `base-sepolia` the address must be Circle's USDC, read from [Circle's page](https://developers.circle.com/stablecoins/usdc-contract-addresses) on the day of the change and kept as one constant with that link. The plan has the 7 rows of decision 4.
- [ ] **`--shared-from`** reuses the anchor and the vault, and reads the vault's asset, decimals and rate first. It refuses a house manifest.
- [ ] **Verifier.** The vault's asset equals the manifest's, has 6 decimals, and is Circle's address for a manifest with the `base-sepolia` parameters. The asset's code is not compared with an artifact, because it is Circle's proxy.
- [ ] **Local stack.** It deploys `MockUSDC` first and mints to its accounts. An extra deployer account is no longer needed for the faucet's interval.
- [ ] **Agents** follow decision 6.
- [ ] `TrackedContract` keeps `faucet`, because stored rows of `p2-alpha-1` use it.
- [ ] A manifest template in the vault shape stands next to the house one.

Tests, written first:
- [ ] A fresh deployment has 7 transactions, and its manifest has the vault shape and passes verification.
- [ ] Refused before anything is sent: no asset, an asset with 18 decimals, an asset without code, too small a balance, another asset with the `base-sepolia` parameters.
- [ ] An agent without shares or asset stops with `INSUFFICIENT_FUNDS` and sends nothing. On a `p2-alpha-1` manifest it still claims and stakes platform tokens.
- [ ] A search finds no house contract in `contracts/src`, the deployer or the current ABI module.

### Task 6. Close the stage

- [ ] Both open Low findings of stage 1's Task 6: the role-cost test runs on Anvil with a balance of 20 and bonds at the largest market the bound allows, and `tests/cdp/cdp-wallet.test.ts` asks for a size within the caps.
- [ ] The autonomous drill runs all its scenarios with jurors that stake shares, and checks at the end that the juror contract's balance covers its four sums.
- [ ] Docs: `docs/P1_PROTOCOL_CONTRACTS.md` (one token, the bound in shares, what differs on `p2-alpha-1`), `docs/ARCHITECTURE_GUIDE.md`, `examples/agents/README.md` (how a tester gets shares), the roadmap's stage table and the progress record. `tests/status-copy.test.ts` requires the README, the roadmap and the website to name `BlinkToken` and `FixedPriceSource` while `p2-alpha-1` is served, so those sentences stay. The progress record notes what #64, item 8 still needs.

## 5. Verification

`pnpm verify:plan` prints the commands for each diff, and its output decides. Expect:

| Task | Commands besides `pnpm check:changed` |
| --- | --- |
| 1 | `pnpm test:contracts`, `pnpm test:contracts:seeds`, `pnpm test:anvil` |
| 2 to 6 | these, `pnpm build:services`, `pnpm test:service-build`, `pnpm test:postgres`, `pnpm drill:restore:test`, `pnpm alpha:local`, and `node --import tsx --test tests/alpha/autonomous.test.ts` |
| 3, 5 | also `pnpm build`, `pnpm test:browsers`, and the pages export check, because `packages/schemas` changes |

`pnpm images:smoke` has no CI job. Task 5 changes it, so run it or report it as not run.

## 6. Risks and review focus

1. **Stake and rewards in one balance.** Any check that looks at the balance alone is wrong now. Review every transfer in `BlinkJurors` and every transfer into it from `BlinkMarkets` and `BlinkResolution`.
2. **`p2-alpha-1` loses something the hosted services need.** Tasks 2, 3 and 5 each test the committed manifest with the indexer, the tracker and the agents.
3. **Too little juror stake.** The stake is real testnet USDC now, not free tokens. With a default of 10 shares, one juror gives room for half a pair. The launch needs 4,000 shares (O-34).
4. **A juror's principal can lose value with the vault** (accepted in O-32). `MockYieldVault` never falls, so the testnet does not show it.
5. **Conflicts with open work.** #109 changes `BlinkMarkets` and its tests, and `main` has moved since stage 1 began. Neither changes this plan's order. Whoever brings the stack up to `main` first converts new uses of `token.clock()` and the faucet in tests.
