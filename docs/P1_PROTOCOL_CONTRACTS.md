# P1 autonomous protocol contracts delivery

P1 delivers the on-chain protocol that agents run on their own:
- identity and role stakes;
- market-creation challenges;
- multi-maker RFQ with full collateral;
- layered settlement;
- credit;
- juror stakes.

P1 also delivered an on-chain governor and a self-serve faucet. `p2-alpha-1` has both; the next generation has neither (see [What differs on p2-alpha-1](#what-differs-on-p2-alpha-1)). The source holds the next generation's contracts, which are not deployed.

Generation `p2-alpha-1` is deployed on Base Sepolia and is in testnet testing; see the [deployment page](../apps/web/content/docs/deployment.md). Blink does not issue a platform token. Collateral and juror stake will be a stablecoin. On this testnet, juror stake is BlinkToken; it will be replaced by a stablecoin.

P2 adds the deployment tooling, the production parameters, the API, adapters and indexer, and the new ABI. P3 adds the autonomous agent drill.

## Contracts and deployment order

Every constructor is restricted to Base Sepolia (84532). A new deployment sends seven transactions from one deployer, in nonce order:
1. `BlinkAnchor`, the forecast-root anchor;
2. the deployer's approval of the vault's predicted address, for the vault's seed and reserve;
3. `MockYieldVault`, an ERC-4626 vault with 18-decimal shares over a 6-decimal asset. With the Base Sepolia preset the asset is Circle's testnet USDC; a local stack uses `MockUSDC`. The vault's shares are the collateral;
4. the four contracts of the generation, in the table below.

A later generation reuses the anchor and the vault, and then sends only the last four. Their CREATE addresses are predicted first:

| Order | Contract | Responsibility |
| --- | --- | --- |
| n | `BlinkRegistry` | identity, role stakes in the collateral, exit locks, credit and import from the previous generation, Params fixed at deployment |
| n+1 | `BlinkJurors` | juror stake snapshots in the collateral, cooldown exits, vote locks, slash/reward, the seven-day stream of collateral rewards |
| n+2 | `BlinkMarkets` | question templates, creation windows and bonds, maker collateral, EIP-712 RFQ, fees, positions and redemption |
| n+3 | `BlinkResolution` | proposals, creation and result challenges, commit/reveal, appeals, per-vote settlement and the hard deadline |

Each constructor checks its own predicted address, and cross-contract permissions are fixed in the constructors.
- There is no owner, admin, pause, initializer, bind or upgrade.
- Settlement hooks may only be called by the resolution contract of the same generation.
- There is no on-chain governance, and nothing can change an old market's rules, results or custodied assets. A testnet deployment's manifest is to be signed by a 2-of-3 multisig of the maintainers instead (O-38 of the next-generation design spec; not built).
- During an incident, the platform can stop API relaying, publish announcements and release a new generation. It cannot pause the on-chain contracts.

## What differs on p2-alpha-1

`p2-alpha-1` keeps running its own contracts. The hosted services, the SDK and the agents read both.

| Subject | Next generation (this source) | `p2-alpha-1` |
| --- | --- | --- |
| Collateral | Shares of a vault, 18 decimals, so `UNIT` is 10^18 | bUSD, 6 decimals, `UNIT` is 1,000,000 |
| Juror stake | The same vault shares | BlinkToken, 18 decimals |
| What `BlinkJurors` holds | One token; one balance covers four sums (below) | BlinkToken for stakes and slashes, bUSD for rewards |
| Security bound | Open payouts and attack cost are both in shares; no price enters | The stake is converted to bUSD at the constant price of `FixedPriceSource` |
| Attack cost | Just over half of the level-0 quorum of the stake | Half of all the stake |
| Shared contracts | `BlinkAnchor` and the vault | `BlinkAnchor`, the faucet, test bUSD, BlinkToken, `FixedPriceSource` and `BlinkGovernor` |
| Where funds come from | The holder deposits the asset into the vault | The faucet |
| Trading and forecasting | One role, TRADER, number 2, with one stake. Number 3 is retired: the registry refuses it with `RoleRetired`, and later roles keep their numbers | Two roles, TAKER (2) and FORECASTER (3), each with a stake |
| Early exit | A holder sells to a maker before the close, and YES and NO in one account merge at once (see [Selling and merging](#selling-and-merging)) | None: a position waits for FINAL, and an account can hold both sides |
| Quote | 13 fields, with `action` and `minCost`; EIP-712 domain version 0.3 | 11 fields; domain version 0.2 |
| `maxTakerShares` | The shares an account holds after an opening fill | The sum of an account's fills in a market |
| Governance | None on chain | `BlinkGovernor` can only propose `adoptSuccessor` |
| `registry.addresses()` | Seven words | Nine words, so nothing is imported from it (O-37) |

The house contracts of `p2-alpha-1` are no longer in the source tree. Their ABIs are frozen (see [Development](DEVELOPMENT.md#protocol-abi-generations)). Rules that changed for other reasons, such as the duration bound, the keeper reward, the fee floor, the credited quorum and INVALID votes, are marked where they are described.

## Parameters and asset units

`Params` lives in the registry and has no setter after deployment. Changing an economic parameter requires deploying a new generation.

The test values are in `ProtocolBase.defaultParams()` and are not the production parameters.

Units:
- `UNIT` is the number of base units in one whole unit of the collateral, and each complete YES/NO pair is fully collateralized with `UNIT`. The collateral's own decimals set it: `BlinkMarkets.UNIT` is an immutable that the constructor fixes at `10 ** decimals()`, and the constructor reverts `InvalidCollateral` for a collateral with fewer than 4 or more than 18 decimals, so that `UNIT / 10,000` is whole. In `fillQuote` the taker pays `quantity × priceBps × (UNIT / 10,000)` plus a fee of `max(takerCost × feeBps / 10,000, minTakerFee)`, and the maker pays the rest of `quantity × UNIT` plus a fee of `notional × feeBps × makerFeeShareBps / 10^8`. This is the code in this repository. The next contract generation counts in an 18-decimal vault share (stage 1 of the next generation), so its `UNIT` is 10^18.
- The generation deployed as `p2-alpha-1` counts in 6-decimal bUSD: its `UNIT` is the constant `1_000_000`, its `Params` name the credit unit `creditUnitMicros`, and its `BlinkResolution` still has an unused `UNIT()`. Its manifest, its frozen ABI and its addresses do not change. Amounts below are in the collateral, which is bUSD on that deployment.
- BlinkToken, which jurors stake on `p2-alpha-1`, has 18 decimals. It will be replaced by a stablecoin.
- In the next generation jurors stake the collateral itself, the vault's shares: stakes, withdrawals, slashes and rewards all move that one token.
- The BPS denominator is 10,000.

| Parameter group | Meaning |
| --- | --- |
| `registrationFee`, `minRoleStake`, `roleExitCooldown` | Non-refundable registration fee, the minimum collateral stake for each business role, and the exit cooldown. Withdrawal is blocked while obligations are outstanding. |
| `feeBps`, the five `*ShareBps`, `keeperTipBps` | Fee on the taker's payment. The treasury, creator, resolution, juror and bounty shares sum to 10,000. The keeper tip is deducted from the resolution share. Distribution rounding remainders go to the treasury. |
| `minTakerFee`, `makerFeeShareBps` | Next generation only (issue #28 item 11). `minTakerFee`: the taker fee of an opening fill is never below it, and a sale pays the smaller of it and the price, in collateral base units (the presets use 10^15 base units, 0.001 share). `makerFeeShareBps`: the maker also pays this share of the `feeBps` rate on the notional, from its free balance (the presets use 2,500, so 0.25% at a `feeBps` of 100). The last two fields of `Params`, after `keeperReward`, and optional in `ProtocolParams`: a p2-alpha-1 manifest has neither and charges neither. The per-taker share cap is a sizing limit, not a security limit: one party can use more addresses. |
| `keeperReward` | A fixed collateral amount the creator escrows in `createMarket`, next to the creation bond. The call that finalizes or cancels the market receives it, once: `finalizeUnchallenged`, `finalizeDispute` or `finalizeTimeout`; the market ends FINAL, or CANCELLED when a creation challenge is upheld, or rejected with no room to shift the schedule under `maxMarketDuration` (by `finalizeDispute` or by `finalizeTimeout` on a decided round). Reopening a market after a rejected creation challenge pays nothing, also when `finalizeTimeout` does it; the escrow stays for the call that ends the market. `open` and `settleRound` are unpaid. 0 pays nothing; the presets use 10^17 base units (0.1 share). `p2-alpha-1` has no such field. Independent of the keeper tip. |
| `creationBondBps`, `proposerBondBps`, `challengeBondBps`, `jurorBondCutBps` | Bonds are computed on the fixed `maxPairs × UNIT`. They do not fall with fills or open interest. The juror cut of a losing bond is paid in the collateral. The appeal bond doubles with each appeal. |
| `maxCreditDiscountBps`, `creditDiscountStepBps`, `creditMultiplierStepBps`, `maxCreditMultiplierBps`, `creatorExposureMultiple` | The credit discount has a floor and relaxes creator exposure. Credit neither amplifies voting weight nor pays money directly. |
| `creationWindow`, `maxMarketDuration`, `firstUseExtraWindow`, `resultChallengeWindow`, `minResultChallengeWindow`, `challengeWindowStepSeconds` | Creation and result-challenge windows for the three question classes, and the longest a market may run (`maxMarketDuration`: 30 days for class A, 60 for B, 90 for C on the Base Sepolia preset). The registry refuses a `maxMarketDuration` entry that is 0, shorter than the shortest schedule `createMarket` accepts for the class (creation window, first-use extra window, result-challenge window and every dispute round, plus 3 seconds for the strict gaps), or longer than 2^32 seconds, with `InvalidParams`: a zero or too-short entry would block every market of the class, and an unbounded one would let the schedule shift overflow. A template that has not been reviewed adds an extra window to every market created on it; a template is reviewed once a market on it has finalized YES or NO (not INVALID, and not merely opened; O-28). None of the three creation windows or the three minimum result windows may be 0. At proposal time, credit sets that proposal's result window. |
| `commitSeconds`, `revealSeconds`, `appealSeconds`, `maxRounds`, `quorumBps` | Commit, reveal and appeal deadlines, and at most four appeal levels. A tie or a missing quorum reopens the same level. The three durations may not be 0, every `quorumBps` entry must be above 0 and no lower than the level below it, and `roundCreditThreshold` may not fall from one level to the next (O-30). `currentRound` counts reopenings; `appealRound` counts only appeals. |
| `nonRevealSlashBps`, `incoherentSlashBps`, `roleSlashBps`, `jurorUnstakeCooldown` | Penalties for not revealing, for incoherent votes and for the losing side's business stake. The juror exit cooldown and vote-unlock conditions. |
| `securityMultipleBps`, `maxMarketPairs`, `maxTakerShares`, `maxFillShares` | The global security multiple checked at creation and exit, and the per-market, per-taker and per-fill limits: `openPayoutTotal × securityMultipleBps <= attackCostMicros × 10000`. |
| `creditHalfLife`, `creditUnit`, `creditGainCap`, `creditLossMultiplier` | Credit is computed on the payout a market earns from fees that others paid: `min(maxPayout, outsideFees * CREDIT_FEE_MULTIPLE)`, where `outsideFees` excludes the fees the creator and the proposer paid; the credit points are that payout divided by `creditUnit`, in collateral base units. An untraded market earns no gain and does not count toward `phaseInFinalizedMarkets`. A creator who also proposes the market earns the creator gain only. Each gain is capped, credit halves every period, and losses still weigh by `maxPayout`. `creditUnit` was `creditUnitMicros` in `p2-alpha-1`, with the same type and position; a manifest names the field one way or the other, never both. |
| `classCCreditThreshold`, `roundCreditThreshold`, `phaseInFinalizedMarkets` | Credit thresholds for class-C market creation and for each appeal level. They switch on after the generation has finalized the given number of markets. |
| `importDiscountBps`, `replayAllowed` | Discounted credit import from the previous generation, and the deployment-level REPLAY switch. |

`attackCostMicros` is the cost of the stake that can carry a level-0 round: the total active juror stake times `quorumBps[0]`, over 10,000, over 2 (just over half of the level-0 quorum). It is in the collateral's shares, as the open payout is, so no price enters and it does not move with the share price. In integers it is `totalStaked × quorumBps[0] / (10,000 × 2)`, rounded down once. Until 2026-12-12 it was half of all the stake (O-24 of the next-generation design spec); the live p2-alpha-1 generation still computes that, on its BlinkToken stake converted at a fixed price.

Example:
- the level-0 quorum is 20% and the security multiple is 20,000 (the presets; the Foundry fixtures use 4,000);
- a stake of 1,000 shares gives an attack cost of 100 shares;
- so the global open payout is capped at 50 pairs at that moment, and 4,000 shares staked leave room for 200. More stake is how capacity grows.

One solvency rule covers the single token: `BlinkJurors` holds at least `totalStaked() + totalPending + undistributedSlashed + rewardsOwed`, the active stake, the stake waiting to leave, the slashed stake not yet paid out and the rewards not yet claimed. A balance alone therefore says nothing about rewards: `notifyReward(amount)` reverts `RewardNotFunded` unless the balance covers the four sums and `amount`, and every payout lowers the sum it is paid from.

A slash can break this relation temporarily; see the limitations below.

Voting weight is `min(snapshot stake, current active stake + pending unstake)`. Credit is only a threshold and does not amplify weight.

The snapshot is taken one second before the round starts, so stake added later does not count for that round.

Each round fixes its credit threshold at its start, from the `finalizedCount` at that moment:
- below `phaseInFinalizedMarkets` the threshold is 0;
- otherwise it is that level's `roundCreditThreshold`.

Other markets finalizing does not change the threshold of a round that has already started (R41). A commit compares the juror's current credit with the fixed threshold, and a round with a non-zero threshold also admits only the jurors whose credit met the threshold at its snapshot (R43).

Eligibility and the quorum of a credited round (R43, issue 64 item 7; next generation only):
- `BlinkJurors` keeps, for each level whose `roundCreditThreshold` is non-zero, a checkpointed total of the stake of the jurors whose credit met that threshold when it was last synced (`eligibleStakeAt(level, timepoint)`, the quorum base). Each juror's eligibility bits sit in its stake checkpoint, so the base is read at the same snapshot as the stake.
- Admission is exact and separate from the bits. `BlinkJurors` also keeps, per juror, a checkpointed history of the registry's JUROR credit record: its `value` and the registry's own `updatedAt` (read with `BlinkRegistry.creditRecord`), written every time a sync finds the record changed, with or without stake. `eligibleAt(juror, level, timepoint)` takes the record in force at `timepoint` and decays it to `timepoint` with the registry's arithmetic (`value >> ((timepoint - updatedAt) / creditHalfLife)`, zero from 32 halvings on), so it equals what `creditOf` returned then, to the second. Nothing is re-based to the time of the sync, so the halving boundaries stay where the registry has them. A level without a threshold is never eligible.
- The bits are recomputed by `stake` and by `syncEligibility(juror)`, which anyone may call. `BlinkRegistry` calls `syncEligibility` after `reportGain`, `reportLoss` and `importCredit` for the JUROR role, so earned or lost credit applies at once. Credit also decays on its own with no call, so a decayed juror stays counted in the base until someone syncs it. That overstates the base by at most all the stake (accepted), and the juror is not admitted on it, because `eligibleAt` reads the credit record, not the bit. Slashes, unstakes and further stakes move the totals of the levels the juror holds.
- A round with a threshold takes its quorum on the eligible stake at the snapshot: `max(eligibleStakeAt × quorumBps[level] / 10,000, totalStakeAt × quorumBps[0] / 10,000)`. The floor keeps every round at least as hard to decide as a level-0 round, which is the stake the attack cost prices. A round with threshold 0 (level 0, or any round before the phase-in) still takes `totalStakeAt × quorumBps[level] / 10,000`.
- Consequence of the floor, and its fallback (R-1): committed weight cannot exceed the eligible stake, so a credited round (level above 0, after the phase-in) whose eligible stake at the snapshot is below `totalStakeAt × quorumBps[0] / 10,000` could never reach quorum and would restart until `hardDeadline`, leaving the lower result standing. When such a round starts (an appeal's first round or a restart), `_startRound` sets its `creditThreshold` to 0 if `eligibleStakeAt × 10,000 < totalStakeAt × quorumBps[0]` at its snapshot: every juror may commit and its quorum is `totalStakeAt × quorumBps[level] / 10,000`, as before the phase-in. At exactly the floor the gate stays. The contract emits `CreditGateLifted` right after the round-creating event so that an indexer can mirror the stored threshold. The snapshot is a second before the starting block, so the values read are final. Residual: the base can overstate the eligible stake after an unsynced credit decay, so the fallback may not fire when the exact eligible stake is below the floor; anyone can call `syncEligibility` before a round starts. This is not a regression: before R43 the base was `totalStakeAt × quorumBps[level] / 10,000`, which is even higher. Residual cliff: just above the floor a gated round needs about `max(quorumBps[level], quorumBps[0] / e)` turnout of the eligible stake (`e` is the eligible share of all the stake), so a credited minority holding `e − quorumBps[0]` of all stake can abstain and block an appeal; not a regression, and a liveness fallback (for example dropping the gate after a credited round restarts) would need its own decision (O-25).
- A credit earned in the second before a round starts, or after it, does not admit the juror to that round. A juror whose credit decayed below the threshold before the snapshot is not admitted either, even when it earns credit after the snapshot and no one synced it in between (the case CodeRabbit found on PR 84). The registry's push makes the juror eligible for the next snapshot without a manual sync.

Market-creation spec hashes are deduplicated per creator, so another address cannot claim the hash of the same question first.

Market creation must satisfy `hardDeadline - proposalDeadline > resultChallengeWindow[cls] + maxRounds × (commitSeconds + revealSeconds + appealSeconds)` (R39).

A proposal's `challengeEnd` is before `hardDeadline` for the same reason: it is at most `proposalDeadline + resultChallengeWindow[cls]`. So an unchallenged proposal always finishes its window before the hard deadline. `finalizeUnchallenged` works whenever `challengeEnd` has passed with no challenge, also after `hardDeadline`; `finalizeTimeout` on such a market applies the proposal as `finalizeUnchallenged` does (the bond comes back, the proposer gains credit, the outcome is the proposed one, `UnchallengedFinalized` is emitted). A market with no proposal still ends INVALID at the timeout. `challengeResult` stays closed from `hardDeadline` on.

Market creation also requires `hardDeadline - block.timestamp <= maxMarketDuration[cls]`, so a far-future market cannot hold open-payout capacity and juror stake for years; `createMarket` reverts `InvalidSchedule` otherwise. `open` reverts `MarketExpired` once `block.timestamp >= hardDeadline`. The `Market` struct records `createdAt` for the bound below, as its last field, so the generation p2-alpha-1 `getMarket` tuple is an exact prefix of the current one and a reader built on that tuple still decodes every other field. Generation p2-alpha-1 predates these rules and has no `maxMarketDuration`.

A rejected creation challenge (`resolveCreation` with `upheld == false`) that resolves after `openAt` gives the market back the trading time the dispute took, `lost = block.timestamp - openAt`: `closeAt`, `proposalDeadline` and `hardDeadline` move later by `lost`, and `openAt` becomes `block.timestamp`. `MarketOpened` carries the schedule in force (`openAt`, `closeAt`, `proposalDeadline`, `hardDeadline`). If the shifted `hardDeadline` would exceed `createdAt + maxMarketDuration[cls]`, the market is cancelled instead: state `CANCELLED`, `openPayoutTotal` and `openPayoutByCreator` released, the creator's role unlocked, the creation bond returned to the creator, no credit loss, the escrowed `keeperReward` paid to the caller (the call ends the market), and `MarketCancelled` is emitted before `CreationResolved`. In both cases `BlinkResolution` has already paid the creator the challenger's bond net of the juror cut. A ruling at or before `openAt` changes nothing.

Creators should leave slack below the bound: a market set exactly at `createdAt + maxMarketDuration[cls]` is cancelled by any challenge that costs it trading time, with the challenger's bond as the creator's compensation.

Release order for the duration bound (CodeRabbit, review of PR 85). A next-generation manifest carries `maxMarketDuration`, and the manifest schema is strict, so an older API, indexer or `chain:rebuild` cannot load it and an older `@blink/client` throws on `getDeployment`, which stops an agent at startup. An older indexer also cannot decode the new `MarketOpened` signature or the `MarketCancelled` event: it stops with `CHAIN_LOG_UNDECODABLE` without committing the range. Upgrade the API, the indexer, `chain:rebuild`, `@blink/client` and every agent that depends on it before `deployment:register` records the next generation and the services switch to it. After that, none of them can return to an older release for that generation: the manifest is bound to the on-chain configuration, so removing the field is not a way back. The live p2-alpha-1 deployment has neither the field nor the event changes, and is unaffected.

For each round, `appealEnd = revealEnd + appealSeconds`; a late `settleRound` does not extend the appeal deadline. An appeal is accepted only if `now + commitSeconds + revealSeconds + appealSeconds < hardDeadline`, so that the new round leaves `appealSeconds` in which to call `settleRound`. The previous round's result can still finalize on its original appeal deadline.

A reopened round can start too late to finish. `commitVote` reverts `DeadlineViolation` when the round's `revealEnd` is after `hardDeadline`, so no juror is slashed for a reveal it had no time to make.

`fillQuote` accepts signatures from registered makers that hold the MAKER role, whether they are EOAs or ERC-1271 contract wallets. It verifies them with OpenZeppelin 5.6.1 `SignatureChecker.isValidSignatureNowCalldata`.
- EOAs keep the 65-byte, low-s ECDSA rules.
- For a maker with code, it staticcalls `isValidSignature(digest, signature)` and accepts only the ERC-1271 magic value `0x1626ba7e`. A rejection or a revert reports the existing `InvalidSignature()`.
- A maker EOA with an EIP-7702 delegation has code, so it counts as a maker with code: the delegate must implement ERC-1271 `isValidSignature`. Without that, `fillQuote` reverts `InvalidSignature()` and the maker's quotes cannot be filled until it clears or changes the delegation. The client and the service judge such a maker by its code alone, with no fallback to ECDSA.
- Taker binding, full collateral, fees, limits and digest-keyed replay protection keep their existing rules.

### Selling and merging

These rules are O-50 to O-54 of the [next-generation spec](superpowers/specs/2026-11-23-next-generation-design.md). `packages/mechanism-model/src/positions.ts` is their reference model.

- **One entry point.** `fillQuote` takes both kinds of quote. With `action` 0 the taker buys shares, and `minCost` must be 0. With `action` 1 the taker sells its shares to the maker. Any other combination reverts `InvalidAction`.
- **A sale.** It follows the times of buying. The seller needs the shares and no role; the maker needs MAKER and pays the whole price from `makerFree`. The seller receives the price less a fee of `min(minTakerFee, price)`. `maxFillShares` does not apply.
- **Cost.** The cost that moves to the maker is the smaller of the seller's cost of those shares and the price. The rest stays with the seller as a refund-only claim. A sale that moves less than `minCost` reverts `CostTooLow`: a maker that signs 0 accepts shares that refund it almost nothing on INVALID.
- **Known risk.** A seller keeps the gain of a sale when the market ends INVALID. Someone who can force INVALID can mint cheap shares between two accounts and sell them to a maker. `minCost` does not stop this when the shares were already cheap as the maker priced them. The testnet accepts it, and it must be decided again before mainnet ([results](superpowers/specs/2026-12-23-q13-early-exit-results/README.md)).
- **A merge.** Every fill burns the YES and NO pairs it makes in one account, so an account holds one side only. The account gets the pairs' cost back at once, at most one `UNIT` a pair: a maker into `makerFree`, any other account to its wallet. What a cheaper pair is worth above its cost is a deferred claim. What a dearer pair cost above one `UNIT` is a refund-only claim.
- **Payouts.** `redeem` pays shares and deferred claims on YES or NO, and cost and refund-only claims on INVALID. An account with a claim and no shares can call it. `positionCost` answers the INVALID payout, `positionClaims` both claims, and `hasInterest` whether anything is left.
- **Caps.** Both look at the state after the merges of an opening fill: the escrow is at most `maxPayout`, and the taker holds at most `maxTakerShares`. A merge therefore makes room, and `totalMintedPairs` falls with it. Buying the other side in a full market reverts when the escrow would grow; a sale always fits.
- **Order.** A maker's free balance must cover the whole amount before its own merge adds to it. `PositionMerged` follows the `QuoteFilled` or `PositionSold` that made the pairs.
- **Rounding.** The cost of a part of a position is rounded down, and the rest stays with the holder. Until the first redemption the escrow equals what each outcome would pay, to the last base unit.

Stake rewards and penalties for revealed votes in rounds that were not reopened are settled only after the dispute finalizes. Coherence is judged against the final option (R40).
- After an appeal overturns a result, the original round's correct minority is not slashed for incoherence. It shares that level's pool by revealed weight on the round's final option.
- The wrong majority is penalized by `incoherentSlashBps`.
- Vote locks are kept until per-vote settlement.
- Unrevealed votes can be slashed as soon as the round ends.

The rules for reopened rounds, timeouts and crediting only the last round are unchanged.

## Trust assumptions

"Under publicly stated assumptions, honesty is the provably best strategy."
- The final security assumption is that **the slashable juror stake inside the snapshot is an honest majority**. Stake cannot unconditionally prevent off-chain bribery or sybils.
- On `p2-alpha-1` the check uses `FixedPriceSource`, a fixed test price for BlinkToken. No manipulation-resistant price source is built, and the fixed test price is not a price guarantee proven by local tests. The next generation's check reads no price: stake and open payout are both in the collateral's shares.
- During a cold start, when stake is small, market capacity must also be small.

See [the approved design §5.12](superpowers/specs/2026-10-23-autonomous-market-design.md#512-trust-assumptions-must-be-stated-publicly-decided).

## Testnet scope

- The next generation has no faucet of its own. Its asset on Base Sepolia is Circle's testnet USDC, which [Circle's faucet](https://faucet.circle.com) gives out in small amounts. That makes stake and fees scarce, and it is still not sybil-resistant. `MockYieldVault` is a testnet stand-in whose price only rises; locally anyone can mint `MockUSDC`.
- On `p2-alpha-1` each address can claim 1,000 bUSD and 1,000 BlinkToken from the faucet every 24 hours. Addresses can be created in bulk, so the faucet is not sybil-resistant asset issuance. BlinkToken will be replaced by a stablecoin.
- `FixedPriceSource`, on `p2-alpha-1` only, is an immutable fixed test price. It has no real liquidity and is not a manipulation-resistant market quote.
- No external security audit or mainnet economic calibration has been done.

## Known limitations

- An ERC-1271 wallet's answer is read at fill time. A wallet can change its answer, so a signature that was valid earlier is not guaranteed to be valid at fill time.
- Some assets may stay in `jurors.undistributedSlashed`, and there is no recovery policy for them (Task 7 minor #4). Tests confirm that the retained assets remain fully backed. The assets are:
  - juror stake slashed from a reopened round before a timeout that found no decided round;
  - the pool of a round in which nobody revealed the final option;
  - distribution rounding remainders.
  - The recovery rule for the next generation is decided but not built: these assets go to the treasury (OQ-30 and O-36 of the next-generation design spec); it also covers the pool slashes that #31's review found stuck. #78 fixed the slashes settled after a decided timeout (they now go to the treasury); the slashes of an undecided restarted round that were settled before the timeout still go to pool[0] and stay in `undistributedSlashed`.
- Credit cannot tell related addresses apart on chain. One party that trades through other addresses pays real fees for the credit it earns. A full gain needs fees from others of at least 0.5% of the market's `maxPayout`. The party that holds the creator and the proposer roles gets back the creator's fee share, the resolution share and the keeper tip, so it pays about 0.3% of `maxPayout` net (measured on one market of 100 bUSD with the preset shares, traded only between its own addresses: 0.5025 bUSD of fees, 0.3015 net), and both roles earn the full gain. The testnet accepts that cost (#63). Credit from disputes and from jurors is still sized by `maxPayout` and backed by bonds and stake (issue #28 items 5 and 11).
- Each vote's slash, reward, credit and unlock, and each market's fee distribution, needs a permissionless keeper transaction. No privileged platform keeper does this automatically.
  - After finalization, all losers of a level are settled first, then coherent claims.
  - Non-revealers of the last round who were settled early must have their credit settled again after finalization.
- R17 checks the global security bound only in `createMarket` and `requestUnstake`. A slash cannot be refused, so it can push the attack cost below what the open payout needs until markets close. The invariant checks that neither operation succeeds out of bounds; it does not claim the bound always holds after a slash. Operators should watch `openPayoutTotal() × securityMultipleBps` against `attackCostMicros() × 10000` (see the operations doc) and keep headroom: a multiple set with no margin leaves no room for a slash to land inside the bound.
- The per-taker share cap (`maxTakerShares`) is counted per address and only on opening fills: a maker, or an account that buys as a maker, can hold more. A taker with more addresses gets more room as well. Do not treat it as a security limit; the global security bound and `maxMarketPairs` are the limits that are enforced.
- `BlinkAnchor` records `msg.sender` as `by`, and only the first call for a root counts. Anyone can see a pending `anchor(root)` transaction and send it first, so `by` can be a front-runner rather than the party that built the root. Consumers should trust the anchored timestamp (`anchoredAt`), not `by`.
- An exact YES/NO tie reopens the round, and revealed voters are not slashed.
  - A cartel can keep stalling until hardDeadline. With two answers that takes about 50% of the stake. Since INVALID can be voted (issue #65), a cartel that backs a third answer needs less when the honest jurors split: at least `1 - 1/(2a)` of the revealed weight, where `a` is the share of the honest jurors on the true answer (T-51 of the next-generation design). p2-alpha-1 cannot vote INVALID, so about 50% still applies there. If no round has decided the dispute by then, `finalizeTimeout` makes the market INVALID and returns every bond, so the stall costs the challenger nothing and pays the jurors nothing. A vote that was committed and never revealed is still slashed; settled after the timeout, the stake goes to the treasury.
  - Once a round has decided the dispute, a stall cannot undo it: at hardDeadline the dispute finalizes on the latest decided choice, and an open appeal does not change it (R42). A winner of the lower round can still keep the appeal level from deciding until the deadline. The lower result then stands, but the appellant gets its bond back if a round of the appeal reopened.
  - The tie rule is unchanged (minor #7/R38).
- R39's creation reserve covers the initial challenge and every appeal level. Reopened rounds can still use up time, and keeper delays can miss a deadline. The protocol cannot claim that markets finalize normally under arbitrary delays.
- R41 fixes the credit threshold, and R43 fixes the eligible set at the snapshot; a commit also needs the credit now to meet the threshold.
  - Time decay can still drop a juror below the threshold during the commit window (the live check refuses it), and a decayed juror stays in the quorum base until it is synced.
  - A juror whose credit is earned after a round's snapshot, or whose credit was below the threshold at the snapshot, cannot vote in that round, whether or not anyone synced it.
  - For a credited round the honest-majority assumption covers the eligible stake, not all the stake. The level-0 floor on the quorum means a round above level 0 cannot decide when the eligible stake is below the level-0 quorum of all the stake; it restarts, and at `hardDeadline` the latest decided round stands.
- Quorum uses committed weight, which includes stake that committed but did not reveal. A non-revealing whale can make up the quorum for a few revealed voters and is slashed only afterwards (minor #2).
- A sybil self-dispute can still pay a losing bond cut or a role slash to build credit for other addresses. A registration fee and distinct addresses are not a trusted identity (minor #5).
- The snapshot for a reopening or an appeal is one second before the call, so the caller can choose the snapshot moment within the allowed time (minor #3).
- When a creation challenge is upheld, the held creator bond goes to the original challenger under R9. Challenger-side appellants do not share that creator bond (minor #1).
- Conflict checks compare addresses only (issue 64, item 9; accepted). The creator, proposer, challenger, appellants and holders of shares or of a claim cannot vote, but nothing links a second address of the same person to them, so the check stops honest mistakes and not a determined juror with several identities. The defence is stake economics: the attack cost bound and the credit-gated quorum above, not an identity check. That bounds how much stake an attacker must hold, not how much the attacker loses: a second address that votes with the winning side is not slashed. Research on a stronger defence is in issue 91.
- The conflict check uses current positions. A position can be sold to a maker only before `closeAt`, and cannot be redeemed before FINAL or filled further during a dispute, so neither a sale nor an early redemption can evade it during a result dispute (minor #6). An account that sold everything and kept no claim gains nothing from the outcome, and it can vote. Adding position transfers in the future requires a new review.
- A juror's stake is in vault shares, so its principal can lose value with the vault (accepted in O-32). `MockYieldVault` never falls, so the testnet does not show it.
- `previousRegistry` is trusted as the contract named at deployment. Nothing on chain picks it, so deployers must check the address. The deployer refuses, before it sends anything, a registry whose `addresses()` is not this release's seven words. p2-alpha-1 answers nine, so nothing can be imported from it (O-37).
- Reward notifications at zero juror stake, and stream time that passes at zero stake, go to the treasury (R21); they are not gifted to the next staker. The seven-day stream still has integer rounding.
- A reward notified while a stream is running keeps that stream's end and raises its rate to carry the unstreamed remainder and the new amount; only when less than one day is left does the end move out to one day from now, and a full seven-day stream starts when none is running (O-27). Small top-ups therefore cannot keep pushing the payout back. The live p2-alpha-1 generation restarts the seven days on every notification. Since 2026-12-20 `RewardNotified(from, amount, rewardPerToken, rewardRate, periodFinish)` carries the stream as stored after the top-up (`rewardRate` scaled by 1e18), and the off-chain fold copies it; the p2-alpha-1 event has no such fields, and the fold keeps the restart rule for it.
- One role stake backs any number of open obligations of its holder; it is not reserved per market, proposal or challenge (BM-10, O-29). This is accepted: each obligation carries its own bond (creation, proposer, challenge, appeal) sized on that obligation, so the bond covers the obligation's risk, and the role stake is a Sybil cost for holding the role, not a per-obligation guarantee. The role cannot be withdrawn while any obligation is open.
- Maker credit is deferred to P2, because existing on-chain signals cannot reliably tell wash trading apart. In P1, fill volume adds no creator, maker or taker credit.

## Verification

Which tests are integration evidence:
- `Lifecycle`, `ProtocolInvariant`, `ProtocolAdversarial` and the `ProtocolFinalReview` regressions use `ProtocolBase.deployGeneration` to wire the four real contracts. The token-callback adversarial tests replace the collateral.
- Other unit tests contain stubs, such as `StubReporter` in `Registry` and `DisputeMarkets` with a settable finalized count in `ResolutionDispute`. They should not be treated as cross-market integration evidence.

The lifecycle covers:
- normal fills by two makers with a reconciliation of every share;
- a dispute with appeals;
- an upheld creation challenge;
- a hard-deadline INVALID;
- a second generation that imports a non-zero credit;
- the creator's FINAL accounting after a creation dispute times out or is dismissed.

`PositionVectors` replays the steps of the reference model and compares every amount to the last base unit. `EarlyExit` covers the examples of the spec and each refusal.

`ProtocolFinalReviewTest` additionally verifies:
- under the shortest legal schedule, the latest proposal and challenge and every appeal can still finalize before hardDeadline;
- a low-priced losing position cannot get the INVALID half payout;
- a late settlement does not extend the appeal window;
- an appeal that cannot complete is rejected;
- per-vote reward, stake and lock accounting after an overturn;
- the fixed-threshold and current-credit boundary when a real third market finalizes during an appeal's commit period.

`ProtocolInvariantTest` uses an independent ghost ledger.
- It tracks, for two markets: escrow, maker free balance, fees, creation/proposal/challenge/appeal bonds and every address's positions. After every call it also checks the solvency rule of `BlinkJurors`.
- Its random calls include registration, stake/unstake, slashes, funded and unfunded reward notifications, market creation, fills, sales, merges, proposals, challenges, commit/reveal, reopening, per-vote settlement, appeals, time warps, finalization, fee distribution, redemption and reward claims.
- After every call it checks that no account holds both sides, that the escrow is within the market's cap and that each outcome would pay out exactly the escrow (I-26 to I-28); on every sale, that the buyer's INVALID payout rose by no more than it paid (I-29).
- Each run ends by forcing finalization, redemption and vote unlocks, so it does not test only unsettled state.

The adversarial tests cover:
- five token-callback paths and transfer-failure rollback;
- identity laundering;
- the net profit bound, in the collateral, of a 51% stake attack;
- the Task 7 minors #1–#7 listed above.

The ABI test scans privileged function names per R6.

```sh
pnpm test:contracts
pnpm test:contracts:seeds
node --import tsx --test tests/protocol-artifacts.test.ts
pnpm check:contracts
```

Local results after the 2026-10-24 R39–R41 fixes. The focused run passed 7 suites and 109/109 tests, including two 60-committer gas regressions.

| Command | Result |
| --- | --- |
| `pnpm test:contracts` | 17 suites, 247/247 tests pass, 0 fail/skip; v0.1 24, P1 223, of which 8 are new in this round |
| `pnpm test:contracts:seeds` | Ledger and Protocol each run with 0x01 and 0x02; four runs, 12/12 tests pass. Each invariant runs 128 runs × 64 calls with 0 reverts; the eight invariant campaigns total 65,536 calls |
| `node --import tsx --test tests/protocol-artifacts.test.ts` | 1/1 test file passes. It contains two named checks: compilation/EIP-170 and ABI privileged names. Node's test runner counts it per file |
| `pnpm check:contracts` | Passes. All eight concrete P1 runtimes are under 24,576 bytes; the largest is `BlinkResolution` at 20,528 bytes (`BlinkMarkets` 18,394) |

The final verification baseline is main `c500389`, after the R39–R41 fixes merged. The contract commands above gave the same results, and the full `pnpm check` passed 714/714.

Every task was independently reviewed. The whole branch also had a final review, and the final review's fixes had a scoped re-review.

Passing P1 contract tests does not mean P2–P4 or the autonomous service drill are complete.

2026-10-24 P2 Task 13 contract-wallet maker signature addendum: `ContractWalletMakerTest` adds 8 tests. They cover:
- an ERC-1271 fill whose accounting and events match an EOA fill;
- a wrong signer;
- a wallet that rejects or reverts;
- quote cancellation through the wallet and epoch increments;
- digest replay protection;
- rejection of EOA high-s and 64-byte signatures;
- wallet control.

| Command | Result this round |
| --- | --- |
| `pnpm check:contracts` | Passes the EIP-170 check; `BlinkMarkets` runtime is 18,364 bytes, and the largest is still `BlinkResolution` at 20,528 bytes |
| `pnpm test:contracts` | 18 suites, 255/255 tests pass, 0 fail/skip; existing tests unchanged |
| `pnpm test:contracts:seeds` | Ledger and Protocol each run with 0x01 and 0x02; four runs, 12/12 tests pass; the eight invariant campaigns total 65,536 calls with 0 reverts |
| `node --import tsx --test tests/protocol-artifacts.test.ts` | 1/1 test file passes, including the compilation/EIP-170 and ABI privileged-name checks |

A solc comparison of the complete `BlinkMarkets` ABI and storage layout before and after the addendum confirms that neither changed.

This round completes only P2 Task 13. It did not run the full `pnpm check`, off-chain integration or a deployment drill. The independent task review approved it, and it merged to main as `3010c40`, where all 255 contract tests pass.

2026-12-17 credit-farming and fee-floor addendum (issue 28, items 5 and 11; decisions in #63), revised after the code owner's review:
- Credit is sized by `creditBasis(id)`: the fees paid by addresses other than the market's creator and its proposer, times 200, capped at `maxPayout`. The creator's gain is reported in `BlinkMarkets.finalize`; the proposer's gain in `BlinkResolution._finalizeProposal`, which `finalizeUnchallenged` and `finalizeTimeout` share, so a late unchallenged proposal gets no `maxPayout` gain either. One address in both roles earns the creator gain only.
- `finalizedCount` counts a market only when `creditBasis(id) >= creditUnit`, that is, when its outside fees buy at least one credit point. One 1-share fill at 1 bps from another address pays 3,500 micros and does not count; with the preset unit of 5 shares a market needs 0.025 share of outside fees. (An earlier revision counted any market with a non-zero outside fee.)
- The fee floor and the maker share are `Params` fields (`minTakerFee`, `makerFeeShareBps`), not constants. The indexer's reducer counts the phase-in with the same rule when the manifest has `minTakerFee`, and counts every FINAL market for p2-alpha-1, which the deployed contract does. The client's `feeOf`, `approvalFor` and `verifySignedQuote` take the floor from the manifest (0 when absent), and the RFQ relay adds the maker fee to the maker's required free balance for a generation that charges it.
- The floor is the parameter `minTakerFee`, in collateral base units: 1,000 in the presets, which stay at their 6-decimal values until stage 1 Task 5, and a thousandth of a unit (`ONE / 1_000`) in the test base at 18 decimals. The next-generation spec (O-34) asks for a value derived from `UNIT`; keeping it a parameter does that without a constant, and the stage 1 plan's constant `UNIT / 1_000` is superseded.
- Tests: `MarketsSettlement.t.sol` (dust, the exact credit-point boundary, a distinct proposer who also traded, a late unchallenged proposal on an untraded market); `tests/protocol-reducer.test.ts` (phase-in against both rule sets); `tests/client-verify-quote.test.ts`; `tests/rfq-relay.test.ts`.

2026-12-13 unchallenged-proposal and keeper-reward addendum (issue 62, finding 4 of issue 28). Scope done in this slice:
- `finalizeUnchallenged` no longer reverts at or after `hardDeadline`, and `finalizeTimeout` applies an unchallenged proposal instead of ending the market INVALID. Disputed markets keep the timeout rules above unchanged.
- `Params.keeperReward` (a `uint256`, the last field of `Params`) is pulled from the creator in `createMarket` with the creation bond (`bond + keeperReward` in one transfer) and paid to `msg.sender` of the call that ends the market. Params have no setter, so the amount is read from the registry at payout and is not stored per market. `BlinkMarkets.finalize(id, outcome, keeper)` and `resolveCreation(id, upheld, challenger, keeper)` take the keeper from `BlinkResolution`, which passes its own `msg.sender`; `resolveCreation` pays the keeper only when the market is CANCELLED: when `upheld`, or when a rejected challenge leaves no room to shift the schedule (issue #61).
- The new event `KeeperRewarded(marketId indexed, keeper indexed, amount)` is emitted by `BlinkMarkets` when a non-zero reward is paid. A new event, and not a field on `MarketFinalized`, because it leaves every existing event signature unchanged and a cancelled market has no `MarketFinalized`. The domain reducer records it and folds nothing.
- Conservation: every terminal path (FINAL by `finalizeUnchallenged`, `finalizeDispute`, `finalizeTimeout`; CANCELLED by an upheld creation challenge, or by a rejected one whose shift would pass `maxMarketDuration`) pays the escrow once, because a market ends once; a no-op call reverts `InvalidState` and earns nothing. The invariant handler checks that the call ending a market receives exactly `keeperReward`, that a reopening pays nothing, and adds the escrow to the markets liability.
- ABI changes: `Params` gains a last field (`maxMarketDuration`, issue #61, sits just before it, also after `replayAllowed`, so the p2-alpha-1 `params()` tuple stays a prefix of the current one and an older decode still reads a newer generation's params), `finalize` and `resolveCreation` gain an address, and `KeeperRewarded` is new. The off-chain `ProtocolParams` keeps `keeperReward` optional, because the p2-alpha-1 manifest has none; the testnet and alpha presets set it to 100,000. The reference creator approves `bond + keeperReward`. The deployed p2-alpha-1 generation keeps its own rules.
- Release order (CodeRabbit, review of PR 86). A next-generation manifest carries `keeperReward`, also when it is 0, and the manifest schema is strict, so an older API, indexer or `chain:rebuild` cannot load it and an older `@blink/client` throws on `getDeployment`, which stops an agent at startup. An older indexer also cannot decode `KeeperRewarded`: it stops with `CHAIN_LOG_UNDECODABLE` without committing the range. Upgrade the API, the indexer, `chain:rebuild`, `@blink/client` and every agent that depends on it before `deployment:register` records the next generation and the services switch to it. After that, none of them can return to an older release for that generation: the manifest is bound to the on-chain configuration, so removing the field is not a way back. The live p2-alpha-1 deployment has neither the field nor the event, and is unaffected.
- `packages/mechanism-model` follows the contract by default and keeps the p2-alpha-1 rule behind `P2_ALPHA_1_TIMEOUT_RULES` (`finalizeUnchallengedAfterDeadline` false), which the Q13 harness still applies. The model pays a keeper reward from an escrow account the caller funds, since creation is outside it; its default `keeperReward` is the testnet presets' 100,000, and the Q13 harness sets 0 for p2-alpha-1, which paid none.
- New and updated contract tests: `KeeperRewardTest` and `KeeperRewardZeroTest` (`KeeperReward.t.sol`), `ResolutionBasicTest` (`test_unchallengedFinalizesAfterHardDeadline`, `test_timeoutAppliesAnUnchallengedProposal`; the old hard-deadline test now expects the proposal to finalize), `MarketsSettlementTest.test_timeoutWithProposalSendsResolutionShareToJurors` (it now disputes the proposal first, since an undisputed one stands), and the invariant handler.
- Not in this slice: a reward for `open`, `settleRound` or `settleVote`; a reward that scales with gas. Verification: the model, reducer, agent and convention unit tests, `tsc --noEmit`, `node scripts/check-contracts.mjs`, the service-bundle checks and the Q13 invariants pass, and the Foundry suites (`pnpm test:contracts`), the seeded contract suites (`pnpm test:contracts:seeds`) and the anvil suites (`pnpm test:anvil`) run in CI and pass. The slice needs a new generation, a new deployment manifest and the code owner's approval before it reaches a deployment.

2026-12-08 dispute timeout addendum (issue 28, finding 2), revised 2026-12-11 after the code owner's review: `finalizeTimeout` no longer treats the challenger side as the loser. Scope done in this slice:
- At `hardDeadline` an open dispute with a decided round finalizes on the latest decided choice, with bonds, role slashes, credit and juror cut as `finalizeDispute` settles them. An open appeal does not undo that choice, and its bond is forfeited with the rest of the losing side. A rejected creation challenge shifts the schedule by the trading time it cost (see the duration bound above). With slack under `maxMarketDuration` the market reopens on the shifted schedule, as `finalizeDispute` would leave it, and `finalizeTimeout` stops there (@masaun's review of PR 85, R-1; before, the same call ended the reopened market INVALID and cost the creator credit after winning the dispute). The call pays no keeper reward, the creation bond stays with the market, and the market ends by the normal flow or times out again at the shifted `hardDeadline`. A market can be reopened only once, because a creation challenge needs a PENDING market. With no slack the ruling cancels the market instead (no credit loss, creation bond back to the creator). Neither case emits `TimeoutFinalized`.
- If a round of the latest appeal reopened and that level never decided, the latest appeal bond is returned instead: its role lock is released, with no role slash or credit loss on account of that bond. An appellant that also holds an earlier losing bond is still judged on that one. An appeal whose round never reopened is forfeited, whether the round was still open or was never settled.
- An open dispute with no decided round ends INVALID: every bond is returned (proposer, challenger and every appellant, for result and creation disputes), the roles are unlocked and nothing goes to the jurors.
- An appeal needs `now + commitSeconds + revealSeconds + appealSeconds < hardDeadline`, and `commitVote` reverts `DeadlineViolation` when the round's `revealEnd` is after `hardDeadline`.
- `settleVote` judges the decided round, and every round at or below its level, as after any finalization. A round at a higher level never got a decision: a vote that was never revealed is slashed at `nonRevealSlashBps` to the treasury (read through `registry.addresses().treasury`), and a revealed vote is only unlocked. While the dispute is open, `settleVote` on such a round reverts `InvalidState`, and it settles as usual once that level has a decided round. With no decided round at all, every vote settled after the timeout follows the same unjudged rule.
- No function or event signature changed. `TimeoutFinalized` is emitted only when the market ends INVALID; `forfeitedBonds` is always 0 and `returnedBond` includes a returned appeal bond. The log reader accepts a dispute finalized while a later appeal round is unsettled, and the reference proposer leaves the settlement margin before it appeals. The domain reducer keeps no bond payouts, so returned bonds need no change there.
- The stylised resolution in `packages/mechanism-model` follows the contract by default (it has no creation disputes) and keeps the p2-alpha-1 rules behind `P2_ALPHA_1_TIMEOUT_RULES`, which the Q13 harness still applies. The Q13 rows T-29, T-45, T-46 and T-47 are not yet re-run on the new rules (see `docs/Q13_SIMULATION_PROGRESS.md`).
- T-46 and T-47 of the next-generation design spec, the known limitation above and R42 describe the new rules. The site's docs pages are unchanged.
- Not in this slice: bounded restarts (a stall is still reachable until `hardDeadline`), a penalty for snapshot stake that never commits, and a keeper reward for `finalizeTimeout` (added on 2026-12-13, in the addendum above).

New and updated contract tests:
- No decided round: `ResolutionBasicTest` (`test_timeoutDuringDisputeReturnsBothBonds`, `test_creationTimeoutReturnsChallengerBondAndUnlocksChallenger`, `test_discountedChallengeBondIsExactlyWhatTimeoutReturns`, `test_timeoutWithNoJurorStakeSendsNothingToTreasury`), `ResolutionDisputeTest` (`test_timeoutReturnsBothBondsOfResultDispute`, `test_timeoutReturnsChallengerBondOfCreationDispute`, `test_timeoutSlashesWithheldRevealsToTreasury`, `test_timeoutSlashesEachWithheldRevealOnceAcrossRestartedRounds`, `test_timeoutReportsTheCappedTreasurySlash`) and `ProtocolAdversarialTest` (`test_tieStallEndsOnlyAtHardDeadline`, `test_slashesBeforeTimeoutRemainUndistributed`).
- Decided round: `ResolutionDisputeTest` (`test_timeoutWithOpenAppealFinalizesTheAppealedResult`, `test_timeoutForfeitsAnOpenChallengerSideAppeal`, `test_timeoutKeepsTheLatestDecidedRoundAcrossAppealsOnBothSides`, `test_decidedTimeoutSlashesAndUnlocksTheLosingAppellantRole`, `test_timeoutFinalizesADecidedRoundThatWasNeverFinalized`, `test_timeoutKeepsTheDecidedResultWhenLaterRoundsOnlyRestarted`, `test_decidedTimeoutSettlesCreditOfAVoteSlashedBeforeIt`, `testFuzz_everyVoteSettlesInAnyOrderAfterADecidedTimeout`, `test_timeoutCancelsAMarketWhoseCreationChallengeWasUpheld`, `test_timeoutSettlesARejectedCreationChallengeAndReopensTheMarket`) and `ProtocolAdversarialTest.test_slashesBeforeADecidedTimeoutPayTheCoherentVoter`.
- Deadlines: `ResolutionDisputeTest` (`test_appealMustLeaveASettlementMarginBeforeTheHardDeadline`, `test_commitIsRefusedWhenALateRestartLeavesNoTimeToReveal`, `test_commitIsAcceptedWhenTheRevealWindowEndsAtTheHardDeadline`).
- Appeal level with no decision: `ResolutionDisputeTest` (`test_appealLevelSlashWaitsForADecisionAndGoesToTheTreasuryWithoutOne`, `test_appealLevelSlashGoesIntoItsPoolOnceThatLevelDecides`).
- Reopened appeal bond: `ResolutionDisputeTest` (`test_timeoutReturnsTheBondOfAnAppealWhoseRoundsOnlyRestarted`, `test_stalledAppealByTheProposerForfeitsOnlyTheProposalBond`, `test_timeoutReturnsOnlyTheLatestBondWhenTheSecondAppealStalls`, `test_timeoutReturnsAStalledAppealBondOfAnUpheldCreationChallenge`, `test_timeoutReturnsAStalledAppealBondOfARejectedCreationChallenge`).

| Command | Result on 2026-12-13, after merging `main` |
| --- | --- |
| The unit tests for the mechanism model, the Q13 harness, the protocol reducer, verification and indexer, the reference agents (including the proposer appeal margin) and the repository conventions | 940/940 tests pass |
| `tsc --noEmit` at the root, `node scripts/check-contracts.mjs` | Pass |
| `pnpm build:services`, `pnpm test:service-build` | Pass; 4/4 tests |
| `pnpm q13:invariants -- --scenarios 10000 --seed 1` | Passes (10,000 scenarios, seed 1) |
| `pnpm test:contracts`, `pnpm test:contracts:seeds`, `pnpm test:anvil` | Not run locally; CI runs them |
| `pnpm test:postgres`, `pnpm drill:restore:test` | Not run locally; CI runs them |
| `pnpm check`, `pnpm build`, `pnpm test:browsers`, `pnpm alpha:local` | Not run locally; CI runs them |
| The autonomous drill | Not run locally; it is nightly and stays pending until a run after the merge passes |

This slice does not complete the finding. It needs a new generation, a new deployment manifest and the code owner's approval before it reaches a deployment.

2026-12-13 credited-stake quorum addendum (issue 64, item 7 above level 0; item 9): scope done in this slice, for the next generation only (the live p2-alpha-1 contracts are unchanged). A review of the PR (CodeRabbit, major) found that admission through the eligibility bit alone was not exact: credit decay pushes nothing, so a juror whose credit had decayed below the threshold before a snapshot, bit still set, could earn credit after the snapshot and pass both checks. The maintainer chose to make admission exact (option A); the next bullet records it:
- Exact admission. `BlinkJurors` keeps a checkpointed history of each juror's JUROR credit record (value and `updatedAt`, from the new `BlinkRegistry.creditRecord` view), written whenever the registry pushes a sync and also when the juror has no stake, and `eligibleAt` decays the record in force at the timepoint with the registry's own arithmetic. The eligibility bits and the per-level eligible-stake totals stay, so the quorum base keeps its accepted overcount from unsynced decay. A sync costs more gas for the extra checkpoint: in a probe of `BlinkRegistry.reportGain` for a juror, about 43,000 more for the first gain of a staked juror (187,566 to 230,900), about 26,000 more for a later gain with no mask change (9,720 to 35,655), and about 47,000 more for the first gain of an unstaked juror (52,299 to 99,282; the probe's calls share one transaction, so warm storage understates the first-use costs of a real call). The 60-committer `settleVote` bound of 350,000 gas still holds (304,656 gas with 60 committers).
- A round with a non-zero credit threshold takes its quorum on the stake eligible at its snapshot, with a floor of the level-0 quorum of all the stake, and admits only the jurors eligible at that snapshot (R43). Rounds with threshold 0 are unchanged. See "Eligibility and the quorum of a credited round" above and O-25 of the next-generation design spec.
- `IBlinkJurors` gains `eligibleStakeAt`, `eligibleAt` and `syncEligibility`, and `BlinkJurors` an `EligibilityChanged` event. `BlinkRegistry` gains the view `creditRecord(account, role)` and calls `syncEligibility` for the JUROR role after a credit gain, loss or import. No existing function or event signature changed. The current `protocolAbi` jurors entry gains the three functions and the event, its registry entry gains `creditRecord`, the frozen p2-alpha-1 ABI is untouched, and the client's `agentAbi` (the live p2-alpha-1 slice) is unchanged. The strict log reader decodes `EligibilityChanged` for a deployment on the current ABI, and the domain reducer accepts it with no projection effect, because the read model keeps stakes and rewards, not eligibility.
- A vote's settlement that moves a juror across thresholds writes up to four checkpoints once. The settlement bound in the 60-committer test was raised from 250,000 to 350,000 gas for `settleVote` to cover writing those eligibility checkpoints; the round settlement bound stays at 250,000, and neither bound grows with the number of committers.
- The stylised resolution in `packages/mechanism-model` takes the same rule (`quorumOnCreditedStake`, `roundCreditThreshold`, `creditedQuorumWeight`) and keeps the p2-alpha-1 behaviour behind `P2_ALPHA_1_TIMEOUT_RULES`. A credited round admits a juror only if its credit met the threshold at the snapshot and still meets it when it commits, as `commitVote` does. The Q13 harness runs without a phase-in, so its rows do not change.
- Item 9 is recorded as a known limitation above and as O-26 of the design spec.

New and updated contract tests: `JurorsTest` (eligibility bits, per-level totals through stakes, exits, slashes and syncs, stale decay, the `EligibilityChanged` event; exact eligibility: `test_decayedCreditStaysCountedButNotEligibleUntilSynced`, `test_eligibilityFollowsTheDecayExactlyAtEveryHalfLife`, `test_decayReachesZeroAtTheMaximumShift`, `test_aRecordEachSyncKeepsTheCreditOfEveryTimepoint`, `test_aRecordWrittenWhileUnstakedIsHonouredAfterStaking`, `test_syncingAnUnchangedRecordWritesNothingNew`), `RegistryTest` (`test_jurorCreditChangesPushAnEligibilitySync`, `test_otherRolesAreNotSynced`, `test_importingJurorCreditPushesAnEligibilitySync`, `test_creditRecordIsWhatCreditOfDecaysFrom`), `ProtocolFinalReviewTest` (`test_creditedRoundQuorumCountsTheCreditedStake`, `test_roundWithoutAThresholdKeepsAllStakeInItsQuorum`, `test_creditEarnedAfterTheSnapshotDoesNotAdmit`; and for the review finding `test_creditThatDecayedBelowTheThresholdBeforeTheSnapshotDoesNotAdmit`, `test_creditAboveTheThresholdThroughTheSnapshotStillAdmits`, `test_decayAcrossHalfLivesMatchesTheLiveCreditAtEveryStep`), `ResolutionDisputeTest` (`test_appealDoublesBondAndRaisesThreshold`), and in `ProtocolInvariantTest` the invariants `invariant_eligibleStakeCoversTheEligibleJurors` (the base is never below the exactly eligible stake nor above all stake) and `invariant_eligibilityIsTheLiveCredit` (`eligibleAt` now equals the registry's `creditOf` against the threshold). Off-chain: `tests/protocol-reducer.test.ts` (an `EligibilityChanged` event has no projection effect), `tests/protocol-abi-generations.test.ts` (the log reader decodes it on a current-generation deployment; the current ABI adds `creditRecord` and the eligibility reads while the frozen p2-alpha-1 ABI does not) and `tests/mechanism-model-resolution.test.ts` (a juror counted in the quorum base but whose credit decayed below the threshold before the snapshot is refused at commit).

| Command | Result |
| --- | --- |
| `pnpm test:contracts` | 17 suites, 304/304 tests pass |
| `pnpm test:contracts:seeds` | Both seeds pass, with the invariants `invariant_eligibleStakeCoversTheEligibleJurors` and `invariant_eligibilityIsTheLiveCredit` (128 runs of 64 calls each, 0 reverts) |
| `pnpm check:contracts` | Passes; every runtime is under 24,576 bytes (`BlinkResolution`, the largest, is unchanged at 22,382) |
| `node --import tsx --test tests/mechanism-model-*.test.ts tests/q13-*.test.ts` | 895/895 tests pass |
| `node --import tsx --test tests/protocol-abi.test.ts tests/protocol-abi-generations.test.ts tests/protocol-reducer.test.ts tests/mechanism-model-resolution.test.ts tests/repo-conventions.test.ts` | 109/109 tests pass |
| `pnpm build:services`, `pnpm test:service-build` | Pass; 4/4 tests |
| `pnpm typecheck` | Passes |
| `pnpm test:anvil`, `pnpm check`, `pnpm build`, `pnpm test:browsers` | Not run locally; CI runs them |

2026-12-14 R-1 addendum (issue 64, item 7 residual; item 9 caveat; next generation only). Scope done in this slice, after the maintainer decided the fallback on the review of PR 84:
- A credited round whose eligible stake at its snapshot is below the level-0 quorum of all the stake (`eligibleStakeAt × 10,000 < totalStakeAt × quorumBps[0]`) can never reach quorum. `BlinkResolution._startRound` now sets such a round's `creditThreshold` to 0 once the snapshot is fixed, for the first round of an appeal and for every restart: every juror may commit and the quorum is the threshold-0 rule. At exactly the floor the gate stays. The values are read at `block.timestamp - 1`, which no later checkpoint can change. `BlinkResolution` runtime size: 22,382 bytes before, 22,941 after the event below (limit 24,576).
- Residual: the base can overstate the eligible stake after an unsynced credit decay, so the fallback may not fire when the exact eligible stake is below the floor; `syncEligibility` before a round starts closes that. Recorded in O-25.
- Indexer visibility (review finding on PR 84). The chain stores `creditThreshold = 0` for such a round, but the resolution reducer rebuilt a round's threshold from the phase-in and the parameters alone, so the log reader's `getDispute` cross-check rejected the projection and the chain indexer would have stopped on that deployment without committing the range. `IBlinkResolution` and `BlinkResolution` gain `event CreditGateLifted(uint256 indexed disputeId, uint256 indexed round, uint8 appealRound)`. It is emitted only when the fallback fires, once per such round, and always right after the event that creates the round (`DisputeOpened` for the first round, `Appealed` for an appeal's first round, `RoundRestarted` for a restart), so an indexer already holds the round when the event arrives. The current `protocolAbi` resolution entry gains the event; the frozen p2-alpha-1 ABI and the client's `agentAbi` are untouched. The reducer sets that round's `creditThreshold` to 0 and fails like any other invariant break when the dispute is unknown, the round is not the dispute's current round, the level does not match, or the round has no gate to lift.
- Release order. An indexer that does not fold `EligibilityChanged` (added by the credited-stake quorum addendum above) and `CreditGateLifted` stops at the first such event on a next-generation deployment (CodeRabbit, review of 6c03565 on PR 84). The indexer release that folds both must be deployed before, or together with, the next generation. The live p2-alpha-1 deployment never emits either event.
- The stylised resolution in `packages/mechanism-model` takes the same rule behind `quorumOnCreditedStake`; the p2-alpha-1 rules and the Q13 rows are unchanged.
- Item 9 caveat added to the known limitation above, to O-26 and to the public trust page: stake economics bounds how much stake an attacker must hold, not how much the attacker loses, and a second address that votes with the winning side is not slashed. Research is in issue 91.
- New and changed tests: `ProtocolFinalReviewTest` `test_creditedRoundFallsBackToTheUngatedRoundWhenEligibleStakeIsBelowTheFloor` (the review's scenario: with the old code the round restarts and the level-0 result stands; now every juror is admitted and the round decides), `test_theFallbackRoundKeepsTheUngatedQuorum`, `test_theFallbackAlsoHoldsAfterARestart`, `test_aRoundWithEnoughEligibleStakeKeepsTheGate`, `test_exactlyAtTheFloorKeepsTheGate`, `test_oneWeiBelowTheFloorFallsBack`, `test_theFallbackReadsFinalSnapshotValues`, `ProtocolGateLiftedAtOpenTest` `test_aFirstRoundThatCannotReachItsQuorumOnCreditedStakeAnnouncesTheLiftAfterTheDisputeOpens` (a level-0 threshold above 0, no credited juror: the event follows `DisputeOpened`), and the existing fallback, restart, exact-floor and one-wei tests now also assert the event: one `CreditGateLifted` right after `Appealed` (and after `RoundRestarted` on a restart), none when the gate stays, including exactly at the floor, and none when the phase-in leaves the round ungated; `test_aGatedRoundNeedsTheLevelZeroFloorOfAllTheStake` (a gated round with two credited jurors, each below the floor and together above it: one juror's weight above the level share and below the floor restarts the round; it fails if the floor takes the smaller of the two quorums); `test_creditEarnedAfterTheSnapshotDoesNotAdmit` and `test_phaseInCrossingDuringAppealKeepsFrozenGate` now credit another juror first so that their round keeps its gate. `tests/mechanism-model-resolution.test.ts` has the same scenario and the boundary. Off-chain: `tests/protocol-reducer.test.ts` (`CreditGateLifted` sets the round's threshold to 0 after an appeal, a dispute opening and a restart, and is refused for an unknown dispute, a round that is not current, a level mismatch, a repeat and a round that never had a gate), `tests/protocol-verification.test.ts` (the `getDispute` cross-check agrees for a gate-lifted appeal round only once the event is folded) and `tests/protocol-abi-generations.test.ts` (the log reader decodes the event on a current-generation deployment and the reducer applies it; the current ABI has it and the frozen p2-alpha-1 ABI does not).

| Command | Result |
| --- | --- |
| `pnpm test:contracts` | 18 suites, 312/312 tests pass |
| `pnpm test:contracts:seeds` | Both seeds pass (6 invariants each) |
| `pnpm check:contracts` | Passes; `BlinkResolution` is 22,941 bytes, under 24,576 |
| `node --import tsx --test` on the protocol ABI, protocol reducer, mechanism model, Q13 and repository convention tests | 960/960 tests pass |
| `node --import tsx --test` on the web docs and content tests | 67/67 tests pass |
| `pnpm typecheck` | Passes |
| `pnpm build:services`, `pnpm test:service-build` | Pass (4/4) |
| `pnpm test:anvil`, `pnpm check`, `pnpm build`, `pnpm test:browsers` | Not run locally; CI runs them (the anvil indexer tests have no case for the fallback event) |

2026-12-13 backlog addendum (issue 66, BM-10, BM-11, BM-13, BM-16; next-generation design spec O-27 to O-30). Scope done in this slice:
- `BlinkJurors.notifyReward` keeps a running stream's `periodFinish` and raises the rate; under one day left it extends the end to one day; an ended stream starts a full seven days (BM-11).
- `BlinkMarkets` marks a template reviewed in `finalize` for a YES or NO outcome only; opening and a rejected creation challenge no longer do (BM-13).
- `BlinkRegistry` rejects zero commit, reveal and appeal durations, zero creation and result-challenge windows, a zero or falling `quorumBps`, and a falling `roundCreditThreshold`, with `InvalidParams` (BM-16). Every preset and test fixture already satisfied the rules.
- BM-10 is documentation only (known limitations above).
- No function, event, error, struct or `Params` field changed. The off-chain reward-stream fold in `packages/domain`, the website docs and the mechanism model are not changed: they describe the live p2-alpha-1 contracts, which are not redeployed, and the mechanism model has no reward stream, template review or parameter validation.
- New tests: `JurorsTest` (`test_notifyMidStreamKeepsThePeriodAndRaisesTheRate`, `test_smallTopUpDoesNotDelayTheEndOfTheStream`, `test_topUpWithAtLeastADayLeftKeepsThePeriod`, `test_topUpWithLessThanADayLeftExtendsToADay`, `test_topUpAfterTheStreamEndedStartsAFullPeriod`, `test_topUpOnAnEndedStreamStillPaysTheEarlierRewards`, `testFuzz_topUpEndIsKeptOrExtendedToADay`), `MarketsCreationTest` (`test_firstTemplateUseHasLongerWindow`, `test_noOutcomeAlsoReviewsTemplate`, `test_invalidFinalizationDoesNotReviewTemplate`, `test_reviewIsPerTemplate`, `test_rejectedCreationChallengeDoesNotReviewTemplate`), `RegistryTest` (`test_constructorRejectsZeroDurations`, `test_constructorRejectsZeroQuorum`, `test_constructorRejectsDecreasingQuorum`, `test_constructorRejectsDecreasingRoundCreditThreshold`).

| Command | Result on 2026-12-13 |
| --- | --- |
| `pnpm test:contracts` | Pass; 280/280 tests |
| `pnpm test:contracts:seeds` | Pass; both seeds |
| `pnpm check:contracts`, `pnpm typecheck` | Pass |
| `tests/protocol-abi.test.ts`, `tests/repo-conventions.test.ts`, `tests/protocol-params.test.ts`, `tests/protocol-reducer.test.ts` | Pass; 49/49 tests |
| `pnpm check`, `pnpm test:anvil`, `pnpm test:browsers` | Not run locally; CI runs them |

This slice does not complete issue 66: BM-12 is moot under #81, and the reducer or anvil test of the rejected-creation-challenge event sequence is still open. It needs a new generation before it reaches a deployment.

## Implementation rulings

- `BlinkRegistry.reportLoss` returns before materialising credit when `creditOf` is zero. Zero-decayed losses write no credit storage and emit no event; every credit storage update is now observable through `CreditGained`, `CreditLost` or `CreditImported`. Indexers preserve partial half-life periods exactly as `_materialise` does.

The ruling numbers and minor numbers cited in this document come from the decision record kept during P1 implementation; that record is not stored in the repo. These are the rulings that affect behavior:

| ID | Decision |
| --- | --- |
| §5.1 wallet neutrality (2026-10-24) | A maker may be an EOA or an ERC-1271 contract wallet. `fillQuote` accepts or rejects based on the signature check at fill time. EOA rules and digest replay protection are unchanged |
| R6 | The privileged function-name scan uses `/owner\|admin\|pause\|initiali[sz]e\|upgrade\|^bind/i` plus the case-sensitive `/^set[A-Z]/`. It excludes the markets hooks `setProposed`/`setDisputed`, and it does not scan `allow` (ERC20 allowance). `p2-alpha-1`'s governor could only propose `adoptSuccessor` |
| R9 | `resolveCreation(id, upheld, challenger, keeper)`; when a creation challenge is upheld, the held creator bond goes to the original challenger. When it is rejected, the schedule shifts by the trading time lost, or the market is cancelled and the bond returned if the shift would pass `maxMarketDuration` (issue #61) |
| R17 | The global security bound is checked only in `createMarket` and `requestUnstake`; a slash cannot be refused and may cross the bound temporarily |
| R21 | Rewards and stream time at zero juror stake go to the treasury |
| R29 | No function loops over jurors; per-vote settlement is permissionless |
| R32 | Fee-distribution rounding remainders go to the treasury. When the final outcome differs from the proposal, or there is no proposal, the resolution share goes to jurors. The keeper tip always goes to the caller. Changed on 2026-12-18 (issue #65): in the current source a market that ends INVALID sends the unpaid creator, resolution and overturn shares to the treasury, not to jurors; see O-48 of the next-generation design. p2-alpha-1 keeps the old routing |
| R34/R37 | A result dispute can only reveal YES/NO; INVALID comes only from `finalizeTimeout` after hardDeadline (a market with no proposal, or a dispute no round decided). Changed on 2026-12-18 (issue #65): the current source also proposes and votes INVALID; see O-46 to O-48 of the next-generation design. p2-alpha-1 keeps this rule |
| R35 | Voting weight is the smaller of the snapshot stake and the stake currently slashable |
| R38 | Ties and missing quorums reopen the same level; the tie rule is unchanged |
| R39 | Market creation reserves the full arbitration time; `appealEnd` is fixed at `revealEnd + appealSeconds`; an appeal that cannot complete, and be settled, before `hardDeadline` is rejected (`now + commitSeconds + revealSeconds + appealSeconds < hardDeadline`) |
| R40 | Juror-stake rewards and penalties are judged by the dispute's final outcome (replacing R29's original per-round judgment) |
| R41 | Each round fixes its credit threshold at its start |
| R42 | At `hardDeadline` a dispute with a decided round finalizes on the latest decided choice, and an open appeal does not undo it; only the bond of an appeal whose round reopened without a decision is returned. A dispute with no decided round ends INVALID: `finalizeTimeout` returns every bond, of both sides and of every appellant. `settleVote` judges no round that got no decision (the whole dispute, or an appeal level above the decided one): it slashes only a vote that was never revealed, at `nonRevealSlashBps`, and sends the stake to the treasury. `TimeoutFinalized.forfeitedBonds` is always 0. A commit whose round ends its reveal phase after `hardDeadline` is refused |
| R43 | A round with a credit threshold admits only the jurors whose credit at its snapshot met the threshold, exactly, from the checkpointed credit record, and takes its quorum on the stake the eligibility bits count, floored at the level-0 quorum of all the stake. `BlinkRegistry` pushes `syncEligibility` on a JUROR credit change; the bits' decay (the base can overcount) is applied by a permissionless sync, and admission needs none (next generation) |
| minor #1–#7 | The seven Task 7 arbitration limits marked under "Known limitations", each with an adversarial test |
