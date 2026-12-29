# P2 off-chain protocol delivery

A file or directory name that links to GitHub at a fixed commit is no longer at that path; the link opens it, or its directory, as it was then.

P2 rewrote the off-chain side so that the platform keeps only infrastructure. After P2 the platform:
- runs an API, an indexer and a worker;
- holds no private key and signs nothing;
- plays no market role: it does not approve, create, quote, forecast, trade, propose, challenge, arbitrate, keep or fund;
- relays and stores only what agents sign or upload, and cannot forge or alter any of it.

P2 was verified on a local Anvil (chain ID 84532), in local PostgreSQL and in CI. Generation `p2-alpha-1` is deployed on Base Sepolia and is in testnet testing ([deployment page](../apps/web/content/docs/deployment.md)).

The design is [the approved autonomous market design](superpowers/specs/2026-10-23-autonomous-market-design.md). The per-task record, with rulings, deviations and review fixes, is [P2 progress](P2_OFFCHAIN_PROGRESS.md). The contracts are in [P1](P1_PROTOCOL_CONTRACTS.md).

This is a slice of the roadmap, not the whole vision. P3 (reference agents, agent docs, the autonomous drill) and P4 (website, video) are done. The final whole-branch review of P2 is done, and its six findings are fixed and merged.

## What the platform runs now

| Process | Responsibility | Does not do |
| --- | --- | --- |
| API (`apps/api`, modes `scaffold`, `identity`, `markets`) | Self-serve wallet identity, public reads of the indexed protocol, RFQ and quote relay, transaction tracking, content upload, human suggestions, signed forecast submission and windows | Approval, admin actions, quote pricing, any signature |
| Indexer (`apps/indexer`) | Reads the registry, jurors, markets, resolution and anchor of a registered generation, and the faucet and governor of `p2-alpha-1`; reorg handling; projections and read models for credit and fee share | Executing governance |
| Worker (`apps/worker`) | `forecast.schedule`, `evaluation.score`, `alert.deliver`, `alert.evaluate`, `operations.prune` | Discovery, forecasting, baseline, trading, keeping and faucet jobs |
| Web (`apps/web`) | Documentation site and read-only testnet markets | Trading, positions, administration |

[apps/signer] and its container image no longer exist. `assertNoRoleKeys` makes the API, worker and indexer refuse to start when their environment holds a private key, a mnemonic, a key file or a bare 32-byte hex value (see [platform keys](#platform-keys-cannot-exist)).

## What was removed

This is the design's §6 checklist, with the files. Migrations were only added, never edited.

| §6 item | Removed (Task) | Replaced by |
| --- | --- | --- |
| Contracts: the v0.1 `maker`, `admin`, `resultProposer`, `challenger` and `arbiter` roles, the pause switches and `arbitrate`; the fixed bUSD minter | [contracts/src/BlinkMarket.sol], [contracts/src/interfaces/IBlinkMarket.sol] and the v0.1 Foundry tests [BlinkMarket.t.sol], [Adversarial.t.sol], [Invariant.t.sol], [TestBase.sol], plus the v0.1 reducer, ABI, log and store adapters and deployer (5) | The P1 protocol contracts in `contracts/src/protocol/`. `BlinkTestUSD` stays, and `BlinkFaucet` is its immutable minter |
| Market approval flow | [application/{approval,approval-preflight,preparation,creation-tracker,creation-poller}.ts], [adapters/{approval-store,preparation-store,creation-tracker-store,creation-tracking-schedule,creation-receipt-reader,creation-calldata}.ts], the matching ports, [domain/approval.ts], [schemas/{preparation,creation-status}.ts], [scripts/reconcile-creation.ts] (2) | Agents create markets on chain through `BlinkMarkets` |
| Platform agents | [application/{discovery,platform-forecaster,budgeted-model,evidence-fetch,keeper,faucet,trader,resolution}.ts], [apps/worker/src/{execution,trader}.ts], the matching stores, the fixture model gateway and the model budget ledger, [domain/{trader-rule,keeper,prompts,costs}.ts], [fixtures/replay/models/], [scripts/{local-replay,resolution-draft}.ts] (1, 2) | Independent agents; the faucet is on chain |
| Signer and dispatcher | [apps/signer], [infra/Dockerfile.signer], [application/{signer,tx-dispatcher,execution}.ts], [adapters/{signer-client,signing-calldata,signing-rpc,signing-store,gas-oracle,key-file,execution-chain-reader}.ts], [domain/signing-policy.ts], [ports/signing.ts], the platform nonce management and the signing runtime role (migration `0025`) (1) | Nothing: the platform has no business that needs a signature |
| Invite-only identity | [scripts/identity-admin.ts]; migration `0028` revokes every active invite key and drops `blink_identity_admin` (6) | Self-serve wallet identity |
| Single-maker pricing and reservations | [application/{rfq,quote-reconcile}.ts], [domain/pricing.ts], [adapters/{trading-store,trading-admin}.ts], [apps/api/src/trading.ts], [scripts/trading-admin.ts] (1) | The multi-maker RFQ relay |
| Evidence and forecast administration | [adapters/{evidence-admin,spec-archive,forecast-admin}.ts], [scripts/{evidence-admin,forecast-admin}.ts]; migrations `0030` and `0033` drop `blink_evidence_admin` and `blink_forecast_admin` (8, 10) | Hash-addressed content and signed forecasts |
| v0.1 documentation | Fixed roles, manual approval and team-operated disclosures are marked historical in the v0.1 delivery docs and the web role pages | This document, [P2 progress](P2_OFFCHAIN_PROGRESS.md) and the notices below |

Migrations added by P2:

| Migration | Change |
| --- | --- |
| `0025_retire_platform_execution` | Dead-letters queued execution and quote-reconciliation jobs (`RETIRED_P2`), removes the retired storage and roles |
| `0026_retire_platform_research` | Marks retired job types `DEAD`, drops the research, budget, candidate and creation tables, recreates `analytics.final_forecasts` without the platform-agent join |
| `0027_protocol_deployments` | `markets.protocol_deployments`: an immutable record of a verified manifest v2 |
| `0028_self_serve_identity` | Wallet challenges for issue and revoke, the `SECURITY DEFINER` issue and revoke functions, drops `blink_identity_admin` |
| `0029_protocol_index` | Protocol event and projection tables, replacing the retired chain projections |
| `0030_content_and_suggestions` | `content` and `suggestions` schemas, drops `markets.specs` and `blink_evidence_admin` |
| `0031_protocol_resolution` | Proposal, dispute, round, vote, juror, reward-pool and fee projections |
| `0032_rfq_relay` | `rfq.requests` and `rfq.quotes`, immutable |
| `0033_signed_forecasts` | Signed submissions, window roots, `analytics.closed_forecasts`, drops `blink_forecast_admin` and the `evidence` schema |
| `0034_fees_undistributed_alert` | Widens the alert family list for `fees_undistributed` |
| `0035_production_clock` | Redefines `blink.now()` as `clock_timestamp()`, so session settings cannot alter the production clock used by sealed forecast views |
| `0036_canonical_score_outcomes` | Replaces the unique index on `analytics.score_entries` (evaluation versions after `v1`) so it includes the outcome: one score per window, scorer, forecaster, evaluation version and outcome, and corrected outcomes stay append-only |
| `0037_deadline_alert_families` | Widens the alert family list for `deadline_far` and `round_restarted_near_deadline` |
| `0038_trader_role` | Widens the role list of `protocol.account_roles` and `protocol.credit` for TRADER |
| `0039_rfq_sales` | Adds `rfq.requests.action` (`OPEN` or `SELL`) and puts `PositionSold` in the digest index of the maker stats |

## Self-serve identity

An identity is a wallet address. It proves control with a signature and receives an API key, with no invitation and no operator console.

1. `POST /v1/auth/wallet-challenges` (public) takes `{ address, action: "issue" | "revoke", keyId? }` and returns `{ challengeId, message, expiresAt }`. The challenge lives 300 seconds.
2. The wallet signs `message`. The check goes through the `SignatureVerifier`, so EOAs, ERC-1271 contract wallets and ERC-6492 signatures all work. A node failure answers `503 SIGNATURE_CHECK_UNAVAILABLE`.
3. `POST /v1/auth/wallet-verifications` (public) takes `{ challengeId, signature }`. `issue` needs a fresh index (`503 INDEX_STALE`) and a registered account (`403 NOT_REGISTERED`), and returns `{ apiKey, keyId, expiresAt }`. `revoke` needs neither, and revokes the key only if the signing address owns it.

A key lasts 30 days, an address holds at most 5 active keys (`409 KEY_LIMIT_REACHED`), and the scopes are exactly `forecast:write`, `rfq:write`, `content:write` and `suggestion:claim`. A challenge is single use. Challenge and verification attempts are bounded per client IP and per address (sliding windows, `429 RATE_LIMITED`). The `SECURITY DEFINER` functions lock the challenge row, so concurrent verifications issue one key, and they re-read the clock after every lock wait.

Writes that act for an identity also need the matching role in the indexed current generation, checked at request time. The one exception is the content upload, which needs only the indexed registration of the key's wallet (`403 NOT_REGISTERED` otherwise), not a role. Most reads need no key, but the relay reads authenticate the caller (a maker lists open RFQs, only the RFQ's taker lists its quotes) and a forecast window's answers show only the caller's own before the deadline (sealing).

## RFQ relay rules

The relay stores and returns maker-signed quote fields and signature bytes unchanged, and it never prices a quote (`packages/application/src/rfq-relay.ts`, migration `0032`).

- `POST /v1/rfqs` needs `rfq:write` and the role that fills quotes: TAKER on `p2-alpha-1`, TRADER on later generations (`participantRolesOf`). An RFQ stays open 30 seconds, a taker holds at most 5 open RFQs, and an RFQ holds at most 20 quotes, one per maker.
- `action` in the body is `OPEN` (the default) or `SELL`. A request to sell needs no role. It needs the shares: the caller must hold the quantity on that side in the index (`NOT_ENOUGH_SHARES`), and `maxFillShares` does not apply. `p2-alpha-1` refuses the field with the reason `ACTION_UNSUPPORTED` and the name of the generation. `GET /v1/rfqs` shows the action, except on `p2-alpha-1`.
- A bid for a sale has `action` "1" and must name its `minCost`: it is the maker's only protection against shares that refund almost nothing on INVALID, so it is never filled in, and "0" accepts any cost. A maker cannot bid on its own request (`OWN_REQUEST`). The relay refuses a bid when the maker's free balance is below the whole price, or when its `minCost` is above the cost that the sale would move (`INVALID_QUOTE_TERMS`, reason `MIN_COST`, with `costMoved`). When the seller no longer holds the shares, the answer is `RFQ_CLOSED` with the reason `NOT_ENOUGH_SHARES`.
- `GET /v1/rfqs` and `POST /v1/rfqs/:id/quotes` need `rfq:write` and the MAKER role.
- A quote is accepted only if: the RFQ is open; taker, market, side, quantity and action equal the RFQ's; the spec hash equals the indexed market's; the quote names the caller as maker and is signed (ECDSA for a maker without code, ERC-1271 for a contract wallet, the same rule as `BlinkMarkets.fillQuote`); `0 < priceBps < 10000`; the lifetime is at most 60 seconds; expiry is after now and not after the market closes; the epoch is the maker's current one; the digest is UNUSED; the maker's free balance covers `quantity x unit - takerCost`, where `unit` is the base units of one whole collateral token of the deployment (`collateralOf(deployment).unit`, 1,000,000 for a deployment without a `collateral` field).
- The signed fields and the domain follow the deployment (`quoteTypedDataOf` in `@blink/schemas`): 11 fields and version 0.2 on `p2-alpha-1`, 13 and version 0.3 after it. A quote that leaves out `action` and `minCost` opens a position. An opening quote with a `minCost` is refused with `QUOTE_MISMATCH`, and so is a quote that names either field on `p2-alpha-1`. A bid without a `minCost` is an `INVALID_REQUEST` on every deployment.
- The relay runs the checks above, except the signature, first; then it verifies the signature; then it runs them again (clock, RFQ openness, quote expiry, market tradability, index health, epoch, digest, balance), and the store re-checks under the per-RFQ lock that the RFQ is still open.
- Signature checks of quotes and forecasts together are limited to 60 a minute per key and 240 a minute per client IP, each with a burst of that size: over it the answer is `429 RATE_LIMITED` (retryable) with `Retry-After`, and the node is not asked. A quote refused by the checks before the signature, and a retry of a stored forecast with its stored signature, need no check and are not limited.
- Every refusal happens before anything is stored. Writes answer `503 INDEX_STALE` while the index lags more than 30 seconds.
- Quotes go only to the RFQ's taker, cheapest first, or highest first for a sale. The relay may refuse to relay (censorship); it cannot forge or modify a quote.
- ERC-6492 and ERC-8010 wrappers and high-s signatures are refused for quotes: `BlinkMarkets.fillQuote` takes the signature bytes as they are and never unwraps them. A wrapper answers `400 INVALID_QUOTE_SIGNATURE` with `details.reason` `ERC6492_UNSUPPORTED` or `ERC8010_UNSUPPORTED`.
- `@blink/client` `verifySignedQuote` is how the taker checks a quote itself; its context carries the same required `unit`. `approvalFor(quote, unit, feeBps)` gives the fee-inclusive allowance, with `unit` from `collateralOf(deployment)` (1,000,000 for a deployment without a `collateral` field). For a bid the context has `action: "SELL"`, the seller's `position` and `minTakerFee`; it throws when one is missing. The answer is what the seller receives after the fee, the cost that moves and the refund-only claim that stays. A sale needs no allowance.
- `POST /v1/transactions` and `GET /v1/transactions/:txHash` track a transaction for the protocol generation: the sender must be the key's wallet and the target a contract of the current generation, the anchor or, on `p2-alpha-1`, the faucet. Statuses are UNKNOWN, INCLUDED, FINALIZED, REVERTED and REORGED. A new hash is first looked up at `BASE_SEPOLIA_RPC_URL`: one the node does not know is `404 NOT_FOUND` (retryable) and is not stored, and `503 CHAIN_UNAVAILABLE` means the node could not be asked or no RPC is configured. These lookups are limited to 30 a minute per key and 120 a minute per client IP, each with a burst of that size: over it the answer is `429 RATE_LIMITED` (retryable) with `Retry-After`, and the node is not asked. A tracked hash needs no lookup and is not limited.

### Maker-stats decision

Maker credit is an off-chain informational read model only. `GET /v1/makers/:address/stats` (public) counts `quotesRelayed`, `quotesFilled` (sales included) and `quotesCancelledBeforeExpiry`. It has no effect on funds or limits and gates nothing. It is not computed on chain, because quotes that bypass the relay are invisible to it, so no wash-resistant signal exists (see [P1](P1_PROTOCOL_CONTRACTS.md)).

## Content store and suggestions

`POST /v1/content` stores raw bytes (at most 1 MiB; `application/json`, `text/plain`, `text/csv`, `text/html` or `application/pdf`) at their keccak256, through the local object store, and records them in `content.objects`. It needs `content:write` and a registered address. An `application/json` body must be valid UTF-8 JSON and must not wrap a market spec in an envelope (`{ content }`, `{ mediaType, content }` or the upload answer's shape); either is `400 INVALID_REQUEST` and nothing is stored. `GET /v1/content/:hash` is public and returns the exact bytes with the stored media type, an immutable cache, `nosniff` and `Content-Security-Policy: sandbox` (`Content-Disposition: attachment` for HTML). Bytes whose hash no longer matches are never served. Market specs are read the same way: `/v1/markets/:id/spec` returns the exact stored bytes.

The platform storage is a convenience, not a source of trust: anyone can mirror the bytes by hash.

**Archived-bytes rule (class A).** The content store provides storage. Jurors treat a proposal whose `evidenceHash` bytes cannot be fetched from any mirror as unsupported. The P3 agent docs state this rule.

Human suggestions need no identity:
- `POST /v1/suggestions` takes text of 20 to 2000 characters and up to five https `sourceUrls` (never fetched). Limits are 5 per hour per client IP and 500 per day overall.
- Status is derived at read time: `MARKET_CREATED` if a linked spec hash has a market in the index, else `CLAIMED` if a claim exists, else `OPEN`.
- `POST /v1/suggestions/:id/claims` needs `suggestion:claim` and the CREATOR role. There is one claim per creator and no exclusivity.
- A suggestion creates no on-chain right and earns no fee share.

## Signed forecasts, roots and anchoring

- `POST /v1/markets/:id/forecasts` takes `{ horizon, scheduledAt, probabilityBps, contentHash, signature }` with `forecast:write` and the role that forecasts: FORECASTER on `p2-alpha-1`, TRADER on later generations. The service builds the EIP-712 `Forecast` struct itself (domain `Blink Forecast` v1, chain 84532, `verifyingContract` = the manifest's `shared.anchor`), so a signature for another window, market, forecaster or deployment fails with `400 INVALID_FORECAST_SIGNATURE`. EOA, ERC-1271 and ERC-6492 signatures are accepted, and the checked block is stored as `verified_block`.
- Admission uses the database clock under the window row lock, one per forecaster per window. Nothing is stored on any refusal. An identical retry returns the stored `{ digest, leaf }`; its signature is checked again unless it is the stored one. The `Idempotency-Key` of an admitted answer is stored with it, per wallet: the same key with a different answer is `409 IDEMPOTENCY_CONFLICT`. A refused answer does not use its key up.
- The `forecast.schedule` job opens windows only for OPEN, tradable markets and closes them after their deadline. The worker then stores the window's Merkle root, once (a database trigger allows only the one-time set). A window with no standing answer gets no root.
- `forecastLeaf`, `merkleRoot` and `merkleProof` live in `packages/domain/src/forecast-merkle.ts`. `contracts/test/protocol/ForecastMerkle.t.sol` verifies every proof with OpenZeppelin `MerkleProof.verify`, and `tests/forecast-merkle.test.ts` reproduces the pinned root in TypeScript.
- **The platform never anchors and never signs.** `GET /v1/forecast-windows/:id` returns `{ root, leaves, anchor }` with `anchor` read from the index. Any agent may call `BlinkAnchor.anchor(root)`; a forecaster may anchor its own single leaf.
- **Sealing.** Before a window's deadline the answers route returns only the caller's own answer, the window route shows no root or leaves, and the proof route answers `409 WINDOW_SEALED`.
- **Withdrawal** is an annotation, allowed only before the window deadline, by the key that submitted the answer. A withdrawn answer stays listed, stays out of the root and the consensus, and stays in the forecaster's scores and credit.
- **Contamination** is computed from the indexed proposal: a window is contaminated if `proposedAt <= deadline`. There is no annotation path.

### Consensus formula

At FINAL with a YES or NO outcome, `evaluation.score` writes `v2` entries: one `AGENT` entry per submitted answer (a withdrawn answer is scored at the probability that was submitted) and one `CONSENSUS` entry per window, from the answers that still stand. `INVALID` has no Brier score and is counted separately. `LIVE` and `REPLAY` stay separate. A window that already has score rows for the current outcome is not scored again, so rows stored before this rule are left as they are.

```
weight = n < 5 ? 0 : max(0, 0.25 - meanBrier)
```

- `n` and `meanBrier` come from the forecaster's latest 50 scored, LIVE, uncontaminated, non-missing `AGENT` entries. Only scores recorded by the window's deadline count.
- The weight is kept as an exact fraction from the exact Brier sum, never a rounded decimal. Only the final probability is rounded, half up. The forecaster routes return `weightNumerator` and `weightDenominator` in lowest terms, and `sort=weight` compares by BigInt cross-multiplication.
- With no weight at all, the plain mean is used.
- Routes: `/v1/markets/:id/consensus`, `/v1/forecasters`, `/v1/forecasters/:address`, and `/v1/metrics` (adds `consensusBrier`).

Forecaster credit, consensus and maker stats are read models. They affect no rule about funds.

## Public read model

The protocol read routes (deployment, templates, markets, resolution, accounts) need no key and every JSON answer carries the index health in the body. Only the lists page, by `after`/`limit` (at most 100): `/v1/markets`, `/v1/templates`, `/v1/markets/:id/disputes`, the votes of `/v1/disputes/:id`, `/v1/accounts/:address/positions` and `/v1/accounts/:address/fills` (newest block first). Deployment, market detail, fees and account detail take no query. The spec route is raw bytes, so it carries the health in `Blink-Index-*` headers, and the content route carries none. Votes show `choice: null` until revealed. The forecast, window-list and consensus routes and `/v1/forecasters` are paged differently: `cursor`/`limit` (at most 100), answering `{ items, nextCursor }` with no index field. The relay routes (`/v1/rfqs`) page with `after` and answer `{ items, next }`.

| Area | Routes |
| --- | --- |
| Deployment and templates | `/v1/deployment`, `/v1/templates` |
| Markets | `/v1/markets?state=`, `/v1/markets/:id`, `/v1/markets/:id/spec`, `/v1/markets/:id/fees` |
| Resolution | `/v1/markets/:id/disputes`, `/v1/disputes/:id` |
| Accounts | `/v1/accounts/:address` (roles, credit decayed to the request time, juror state), `/v1/accounts/:address/positions` (shares, cost, refund-only and deferred claims, what redeeming would pay on each outcome, and what it pays once FINAL), `/v1/accounts/:address/fills` (each fill that opened a position, as the account's side of it: shares, price, cost and its own fee; a sale is not listed) |
| Forecasts | `/v1/markets/:id/forecast-windows`, `/v1/markets/:id/forecasts`, `/v1/forecast-windows/:id` and `/proof`, `/v1/markets/:id/consensus`, `/v1/forecasters`, `/v1/forecasters/:address`, `/v1/metrics` |
| Relay | `/v1/makers/:address/stats` |

The index is stale when the indexed block's timestamp trails the chain head by more than `INDEX_STALE_SECONDS = 30`. Every identity-acting write then fails with `503 INDEX_STALE`, but nothing on the contracts is affected. The reference for every operation is the generated [API reference](https://blink-markets.github.io/blinkmarket/docs/api/).

## Deploy tooling

- `pnpm contracts:deploy -- --params alpha|base-sepolia --treasury <address> --deployment-id <id> (--asset <address> | --shared-from <manifest>) [--previous-registry] [--deployer] [--out] [--allow-dirty] [--allow-shared-treasury] [--broadcast]` plans seven transactions for a new deployment, each with its nonce: the forecast anchor, two steps for the vault (the approval of the vault's predicted address for its seed and reserve, and the creation of `MockYieldVault` at 4% a year with a seed of 1 and a reserve of 100 units of the asset), then registry, jurors, markets and resolution. A row is a creation (`kind: "create"`, with its predicted CREATE address and the hash of its constructor arguments) or a call (`kind: "call"`, with the contract it is sent to and the hash of its call data); the dry run prints both. `--asset` names the vault's asset. Before anything is sent it must have code and 6 `decimals()`, and the deployer must hold the 101 units of seed and reserve; with the `base-sepolia` parameters it must be Circle's USDC (`CIRCLE_BASE_SEPOLIA_USDC`, `ASSET_NOT_CIRCLE_USDC`). With `--shared-from` the manifest's anchor and vault are reused and only the four generation contracts are planned; the vault's `asset()`, `decimals()` and `rateWad()` are read before anything is sent and must be the manifest's. A manifest without `collateral` (such as `p2-alpha-1`) is refused (`SHARED_WITHOUT_VAULT`). The default is a dry run that needs `--deployer` and no key; the key is read only under `--broadcast`. The dry run makes the same checks of the asset (code, decimals and, for a new vault, the deployer's balance) and prints no plan when one fails; the reads of a reused vault and of the previous registry are made only under `--broadcast`. Chain 8453 is refused (`MAINNET_REFUSED`). On every chain it refuses a deployer that is also the treasury (`SHARED_DEPLOYER_TREASURY`, compared case-insensitively, before anything is planned or sent); `--allow-shared-treasury` is the only override. It writes a manifest v2 after verifying it. The tool has no resume mode. If a step fails after the vault is created, the 101 units of the asset stay in the vault for good (the seed's shares are burned and the reserve has no withdrawal), no manifest is written, and another run creates another vault and needs another 101.
- `pnpm manifest:validate`, `pnpm manifest:verify` and `pnpm deployment:register` handle manifest v2 (`parseProtocolDeployment`; the v0.1 `alpha-2` manifest answers `HISTORICAL_V1_MANIFEST`). It has two shapes. In the vault shape, which the tool writes, `shared` holds only the `anchor`, a `collateral` object (`vault`, `asset`, `decimals`, `rateWad`) says which vault's shares the generation counts in, and there is no `governor` or `tokenPriceMicros`. In the house shape of `p2-alpha-1`, `shared` holds the faucet, bUSD, token, price source, governor and anchor, the manifest has `governor` and `tokenPriceMicros` and no `collateral`, and its collateral is the 6-decimal bUSD at `shared.busd`. `collateralOf(manifest)` gives the collateral address, its decimals and the unit (the base units of one whole token) that the reducer, the relay, the SDK and the agents count in. Verification checks the ABI and runtime hashes, immutables, params and cross-links at one head block, and for the house contracts of `p2-alpha-1` their minters and governor settings. For a manifest with `collateral` it also checks the vault: its code and immutables against the artifact, `asset()` equal to the manifest's asset, 6 `decimals()` of that asset (and Circle's address with the `base-sepolia` parameters), 18 `decimals()` and `rateWad()` of the vault, and `BlinkMarkets.UNIT()` equal to the unit of the manifest. The asset's code is not compared with an artifact. A manifest without `collateral` gets no vault check. Registration writes the immutable `markets.protocol_deployments` row.
- A new generation can reuse the anchor and the vault (`--shared-from`) and imports the previous registry read-only (`--previous-registry`).
- The operator tool is not a running process. No platform process holds a deployer or role key.

Automated tests of the tool run on a local Anvil: `tests/anvil/protocol-deploy.test.ts`. Generation `p2-alpha-1` is deployed on Base Sepolia and is in testnet testing ([deployment page](../apps/web/content/docs/deployment.md)).

## Release order for a new MarketSpec field

A field added to `MarketSpecV02` (the optional `reference` is the first) is read strictly: the schema rejects a key it does not know, and the market-read responses embed the parsed spec. Ship in this order, and let no creator emit the field before every reader in the first three steps runs the new code:

1. The API (`packages/schemas`, the market read model).
2. The web app. An old build parses the market list with the strict schema, so one stored spec with the new field makes the whole `/v1/markets` page fail to parse, not just that market.
3. `@blink/client` and every agent that depends on it. An old SDK fails on the list read (`listMarkets`) and on the market read (`getMarket`) once such a spec is stored, because it parses the embedded spec with its own strict schema, and an old `getMarketSpec` throws on that spec.
4. Only then the creators (the reference creator and any other) that write the field.

An old API that reads a new spec degrades instead of failing: the market shows without its question (the title falls back to "Market N"). Specs already stored stay stored, so there is no rollback of step 4 that removes them: a reader that is rolled back to an older release after a creator has emitted the field fails on those lists until it is upgraded again.

## Platform keys cannot exist

`assertNoRoleKeys(env)` (`packages/runtime/src/index.ts`) throws `PLATFORM_ROLE_KEY_FORBIDDEN` for any variable whose name matches `/PRIVATE_KEY|MNEMONIC|KEY_FILE|SEED/i` or whose value is a bare `0x` plus 64 hex digits. The error names the variable, never the value. `apiConfig`, `workerConfig`, `indexerConfig` and `chainIndexerConfig` call it first. `pnpm deploy:preflight` applies it to the whole service env file. `tests/platform-keys.test.ts` also scans the compose files and Dockerfiles, and `scripts/images-smoke.ts` checks each started container's environment and mounts.

The local alpha (`pnpm alpha:local`) spawns the real API, indexer and worker with an explicit environment and asserts that no actor key appears in their configured or, on Linux, live (`/proc/<pid>/environ`) environment.

## ERC-8004

Not adopted in P2 (design §5.1, an implementer decision). The identity is the `BlinkRegistry` address. ERC-8004 (the identity and reputation registries of Trustless Agents) is to be evaluated in a later generation, and if adopted it must add no privileged role.

## Wallet neutrality

- An identity can be an EOA or a contract wallet that supports ERC-1271 (for example a Coinbase smart account). On-chain fills (`BlinkMarkets`, P2 Task 13) and every off-chain signature check (wallet proof, quote relay, forecasts) accept both. Off-chain checks also accept ERC-6492, except quotes (see above).
- The platform never creates, funds or custodies a wallet for an agent.
- Off-chain checks go through `SignatureVerifier` (`viemSignatureVerifier`). It reads the head block and verifies at that block, and an address with no code must give a canonical 65-byte, low-s signature. A maker with code is asked what `verifySignedQuote` asks it: the calldata `SignatureChecker` sends, the whole word of the answer and 16,777,216 gas. Every answer and failure of a wallet is a verdict; only a node or transport failure is `503 SIGNATURE_CHECK_UNAVAILABLE`. A signature with the ERC-8010 suffix is invalid everywhere. No source under `apps/` or `packages/*/src` calls `recoverMessageAddress` or `recoverTypedDataAddress` directly.
- Coinbase `awal` 2.12.1 has no contract calls and no typed-data signing, so it serves only for funding and transfers. P3 verifies CDP SDK wallets.

## Known limitations

One line each, with where it is enforced or documented. "Progress" is [P2 progress](P2_OFFCHAIN_PROGRESS.md).

Signatures and wallets
- A contract wallet's ERC-1271 answer can change after a check; the platform records the block it checked at (`verified_block` for forecasts). Progress, Task 10; P1 limitations.
- ERC-6492 wrapped signatures are accepted for wallet proofs and forecasts but refused for quotes, because `fillQuote` rejects them. Progress, Task 9.

Identity and rate limits
- A lost issue response leaves an unrevocable key that counts toward the five until it expires. Progress, Task 6.
- The hourly and daily ceilings (wallet challenges, verifications, suggestions), the public read limit, the transaction lookup limit and the signature check limit are in process, so they assume one API instance. Progress, Tasks 6 and 8.
- The legacy `admin` scope is not an `ApiScope` and nothing can issue it. The admin read routes (`/v1/admin/*`) and `pnpm ops:status` still ask for it, so they cannot be used. Progress, Task 6.

Index and read models
- `JurorState.rewardsOwed` is derived from events. A juror's own zero-value `claimRewards` or zero slash settles the contract's checkpoint without an event, so it can exceed the contract by under 1 micro per such call until the next claim; a claim always pays the contract value. Progress, Task 7.
- The journal membership audit refolds history locally on every advancing batch; its cost on a production-sized database is not measured. A `shortcut:` comment names the replacement (an independent inventory). Progress, Task 5.
- The v0.1 `markets.deployments` table is retained (migrations are append-only), beside `markets.protocol_deployments`. Progress, Task 5.
- Old `ENSEMBLE` and `BASELINE` evaluation rows stay in the append-only table and are ignored by public metrics. Progress, Task 2.

Content and suggestions
- The content store is a local object directory (`local-object:<specHash>`); an S3-compatible adapter is not implemented. `SPEC_PUBLIC_ORIGIN` is required in `markets` mode. Progress, Task 8; README.

Relay
- The relay is polling: makers poll `GET /v1/rfqs` and takers poll the quotes. Push delivery (SSE or WebSocket) is open (design §12). Progress, Task 9.
- The platform can refuse to relay (censorship), but cannot forge or modify a quote. Settlement on the contracts is unaffected.

Forecasts
- The platform's API database role can read sealed answers before the deadline. It cannot forge or alter them, because they are signed, append-only and committed by anchored roots. Sealing is a guarantee between agents, not against the platform operator. Progress, Task 10.
- Withdrawal is allowed only before the window deadline (controller ruling), so a forecaster cannot drop an answer after seeing later information. Progress, Task 10.
- A window root is anchored on chain only if an agent anchors it. Progress, Task 10.

Local alpha and tooling
- The alpha protocol windows are 60 seconds, so the scenario runs in real time (about five and a half minutes). No clock offset is used: the API and worker refuse `blink.test_clock_offset_seconds`. Progress, Task 11.
- The worker's health listener is fixed at port 3002, so the harness refuses to start when it is taken (`ALPHA_WORKER_PORT_IN_USE`). Progress, Task 11.
- The live-environment key check reads `/proc/<pid>/environ` and therefore runs on Linux only. Progress, Task 11.
- `assertNoRoleKeys` is a name and shape rule. No legitimate configuration value is a bare 32-byte hex string today, and none can be passed through the environment. Progress, Task 11.
- A deployment on chain 31337 fails, because every constructor reverts `WrongChain` off 84532, so local nodes must use chain ID 84532. Task 4 report (not committed to the repository).
- Verification substitutes each named immutable reference in the artifact template with its expected value, then compares every runtime byte. It also checks the runtime hash and on-chain cross-links. Task 4 report.
- The restore drill checks infrastructure rows, schema, grants and cursor lease recovery of a real `pg_dump` and restore against a quiescent database. The old trading and contract round trip was retired with the v0.1 alpha harness and has no replacement. Progress, Task 1.
- `pnpm build` and `pnpm build:pages` (Turbopack) were not run locally. They run in CI only. The real-PostgreSQL suites do run locally, in a Docker `postgres:17.6` container, the same image as CI.

Documentation
- The web role pages (`apps/web/content/docs/`) still describe the v0.1 roles. They carry a notice and are rewritten in P3 (agent docs) and P4 (website). Until then they must not be read as current role guidance.
- The website home, markets, footer and how-it-works copy and the architecture illustration were corrected to claim no removed feature (no signer, no local-Alpha harness, nothing deployed), but the site is not redesigned: the how-it-works chapters still describe v0.1 under a notice, and P4 redesigns the pages. Progress, Task 12.
- The P2 deployment runbook is not written: [Deployment runbook](DEPLOYMENT_RUNBOOK.md) is the v0.1 procedure and is marked historical.

## Verification

Measured on 2026-10-26 on the Task 12 branch, which is main `4b52d12` (the merge of Task 11) plus the documentation commit `15163ba`. That commit changed documents, the web notices (Markdown and one page's text) and one docs test, and no contract, migration, API or service code, so the contract, database and service suites below ran on the same code as `4b52d12`. Two later commits changed only web copy, the architecture illustration and tests (`d7ea6fd` and fix round 1); after each, `pnpm check` was run again, and no other suite was repeated because none of them reads that code. Toolchain: Node 22, PostgreSQL 17.6 (the CI image), Foundry 1.7.1 through `scripts/foundry.mjs`. Counts are what each runner printed.

| Command | Result |
| --- | --- |
| `pnpm check` | at `15163ba`: 560 of 560 unit tests pass, 0 fail, 0 skipped (12 min 9 s); root and web typecheck, contract checks and the package-boundary check pass (a run before the new notice test was added printed 559 of 559). Re-run after `d7ea6fd`: 560 of 560. Re-run after fix round 1, which added one OpenAPI-index test: 561 of 561 (12 min 59 s), with the same checks passing |
| `pnpm test:postgres` | 36 of 36 tests pass, 0 fail, 0 skipped (79 s, run serially) |
| `pnpm drill:restore:test` | 1 of 1 test pass (74 s): real `pg_dump` and restore |
| `pnpm test:anvil` | 40 of 40 tests pass, 0 fail, 0 skipped (92 s) |
| `node scripts/foundry.mjs forge test --root contracts` | 17 suites, 240 of 240 tests pass, 0 failed, 0 skipped |
| `pnpm alpha:local` | 1 of 1 test pass: the test took 322.3 s, the whole command (contract check, harness start-up, scenario, cleanup) 373 s |
| `pnpm test:images` | 12 of 12 tests pass, 0 fail, 0 skipped (154 s) |

Not run locally: `pnpm build` and `pnpm build:pages` (they run in CI), `pnpm test:contracts:seeds`, `pnpm build:services` and `pnpm test:service-build`, and the browser tests. The real-PostgreSQL suites do run locally.

The forge count differs from the 255 recorded for Task 13 in [P1](P1_PROTOCOL_CONTRACTS.md) because Task 5 deleted the v0.1 contract suites (24 tests in P1's count) and later tasks added tests (for example `Anchor`, `ForecastMerkle` and the credit-clock regressions). The 240 here is the current total.

The local alpha asserts against the API and the chain: FINAL with fees equal to the `FeesDistributed` event and to their breakdown, the redeemed payout equal to `PositionRedeemed`, the anchor visible, the suggestion `MARKET_CREATED`, an index rebuild with no differences, and a key-free environment for every platform process.

Tasks 1 to 11 and 13 were each independently reviewed before merging (the review records were not committed to the repository). The final whole-branch review of P2 is done, and its six findings are fixed and merged.


## Implementation rulings

| Ruling | Decision |
| --- | --- |
| Credit clock (Task 5) | `BlinkRegistry.reportLoss` returns before materialising credit when decayed credit is zero. The reducer keeps the same partial-period and 32-shift clock arithmetic as `_materialise`. Recorded in [P1](P1_PROTOCOL_CONTRACTS.md) |
| R7 | `parseMarketSpec` returns `{ ok, spec, bytes }`; callers hash the bytes, because `schemas` may not import viem |
| R8 | The v0.1 manifest schema lives in `deployment-v1.ts` until its last caller is retired |
| Withdrawal (Task 10) | Allowed only before the window deadline; the removed admin path was a platform action |
| `rewardsOwed` (Task 7) | Stays event-derived (rebuild from events is the rule); the silent self-claim gap is documented |
| Sealing (Task 10) | The API role keeps its read of open-window rows (needed for a forecaster's own answers and duplicate checks); DB-level sealing covers the worker. The operator-read limitation is documented |
| Time (Task 11) | Real time. No clock is shifted; chain waits are conditions on the chain head |
| Quotes and ERC-6492 (Task 9) | Strict parity with `BlinkMarkets.fillQuote`: wrapped signatures are refused |

[apps/signer]: https://github.com/Blink-Markets/blinkmarket/tree/dd9540b/apps/signer
[contracts/src/BlinkMarket.sol]: https://github.com/Blink-Markets/blinkmarket/blob/eb198e4/contracts/src/BlinkMarket.sol
[contracts/src/interfaces/IBlinkMarket.sol]: https://github.com/Blink-Markets/blinkmarket/blob/eb198e4/contracts/src/interfaces/IBlinkMarket.sol
[BlinkMarket.t.sol]: https://github.com/Blink-Markets/blinkmarket/blob/eb198e4/contracts/test/BlinkMarket.t.sol
[Adversarial.t.sol]: https://github.com/Blink-Markets/blinkmarket/blob/eb198e4/contracts/test/Adversarial.t.sol
[Invariant.t.sol]: https://github.com/Blink-Markets/blinkmarket/blob/eb198e4/contracts/test/Invariant.t.sol
[TestBase.sol]: https://github.com/Blink-Markets/blinkmarket/blob/eb198e4/contracts/test/TestBase.sol
[application/{approval,approval-preflight,preparation,creation-tracker,creation-poller}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/aacc5a7/packages/application/src
[adapters/{approval-store,preparation-store,creation-tracker-store,creation-tracking-schedule,creation-receipt-reader,creation-calldata}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/aacc5a7/packages/adapters/src
[domain/approval.ts]: https://github.com/Blink-Markets/blinkmarket/blob/aacc5a7/packages/domain/src/approval.ts
[schemas/{preparation,creation-status}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/aacc5a7/packages/schemas/src
[scripts/reconcile-creation.ts]: https://github.com/Blink-Markets/blinkmarket/blob/aacc5a7/scripts/reconcile-creation.ts
[application/{discovery,platform-forecaster,budgeted-model,evidence-fetch,keeper,faucet,trader,resolution}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/dd9540b/packages/application/src
[apps/worker/src/{execution,trader}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/dd9540b/apps/worker/src
[domain/{trader-rule,keeper,prompts,costs}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/dd9540b/packages/domain/src
[fixtures/replay/models/]: https://github.com/Blink-Markets/blinkmarket/tree/aacc5a7/fixtures/replay/models
[scripts/{local-replay,resolution-draft}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/aacc5a7/scripts
[infra/Dockerfile.signer]: https://github.com/Blink-Markets/blinkmarket/blob/dd9540b/infra/Dockerfile.signer
[application/{signer,tx-dispatcher,execution}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/dd9540b/packages/application/src
[adapters/{signer-client,signing-calldata,signing-rpc,signing-store,gas-oracle,key-file,execution-chain-reader}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/dd9540b/packages/adapters/src
[domain/signing-policy.ts]: https://github.com/Blink-Markets/blinkmarket/blob/dd9540b/packages/domain/src/signing-policy.ts
[ports/signing.ts]: https://github.com/Blink-Markets/blinkmarket/blob/dd9540b/packages/ports/src/signing.ts
[scripts/identity-admin.ts]: https://github.com/Blink-Markets/blinkmarket/blob/aacc5a7/scripts/identity-admin.ts
[application/{rfq,quote-reconcile}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/dd9540b/packages/application/src
[domain/pricing.ts]: https://github.com/Blink-Markets/blinkmarket/blob/dd9540b/packages/domain/src/pricing.ts
[adapters/{trading-store,trading-admin}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/dd9540b/packages/adapters/src
[apps/api/src/trading.ts]: https://github.com/Blink-Markets/blinkmarket/blob/dd9540b/apps/api/src/trading.ts
[scripts/trading-admin.ts]: https://github.com/Blink-Markets/blinkmarket/blob/dd9540b/scripts/trading-admin.ts
[adapters/{evidence-admin,spec-archive,forecast-admin}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/22eba46/packages/adapters/src
[scripts/{evidence-admin,forecast-admin}.ts]: https://github.com/Blink-Markets/blinkmarket/tree/22eba46/scripts
