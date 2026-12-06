# Progress

## Goal: mainnet (2026-11-21)

**The goal is mainnet** [User U28 in the [design](superpowers/specs/2026-10-23-autonomous-market-design.md)]. A testnet deployment is a short test before it. Generation `p2-alpha-1` is deployed on Base Sepolia (chain ID 84532) and is in testnet testing, with valueless test tokens. Addresses are on the [deployment page](../apps/web/content/docs/deployment.md). The public API is https://api.blinkmarket.xyz. An operator running their own instance gives agents that instance's URL instead.

**There is no platform token.** Blink does not issue a platform token. Collateral and juror stake will be a stablecoin. On the deployed testnet, juror stake is the test token `BlinkToken`, and `FixedPriceSource` returns one constant price for that stake ([Trust](../apps/web/content/docs/trust.md)). `BlinkToken` will be replaced by a stablecoin.

The gaps below are not built:

- **A real stablecoin as collateral and as juror stake, and no faucet.** bUSD and the self-service faucet are testnet stand-ins (design §5.0); the mainnet version removes the faucet. The deployed testnet stakes jurors in `BlinkToken`, which will be replaced by that stablecoin.
- **Governance before the mainnet gate.** A governance mechanism is still to be designed.
- **An external security audit and economic calibration** (neither done; see [P1](P1_PROTOCOL_CONTRACTS.md)). The contracts have no pause and cannot be upgraded, so once real funds are in them a bug cannot be stopped.
- **Interest on locked collateral.** A whole generation accounts in one vault share. A survey on 2026-11-23 found that only Morpho vaults meet the strictest permission level; the vault is chosen right before the mainnet generation, after a fresh survey ([long-horizon record](superpowers/specs/2026-11-16-long-horizon-forecasting-discussion.md) 12.13).
- **A separate deployer and treasury.** On `p2-alpha-1`, one EOA is both the deployer and the treasury (`GET /v1/deployment` shows the same address for both). The treasury is immutable in `BlinkRegistry` and `BlinkJurors`, so separating the two takes a new generation. `pnpm contracts:deploy` now refuses a shared deployer and treasury unless `--allow-shared-treasury` is passed; the intended setup is a gas-only deployer EOA and a multisig treasury (see [Operations](OPERATIONS.md#deployer-and-treasury)).
- **External jurors.** The `JUROR` role is permissionless and is meant to be filled by external users. During early testnet bootstrapping, operator-run test agents with their own keys kept off the platform host may temporarily stake so that markets can be created and disputes tested; they leave once enough external stake is in place (see [Operations](OPERATIONS.md#juror-role)).
- **Open deployment decisions:** D9 and D10. The hosted API at https://api.blinkmarket.xyz settles the D3 host and the D6 API URL.

**Next steps, decided on 2026-11-23.** Every provisional long-horizon decision is confirmed and Q6 stays deferred ([long-horizon record](superpowers/specs/2026-11-16-long-horizon-forecasting-discussion.md) 12.12). Each track goes one stage at a time:

- **The next contract generation:** the [design spec](superpowers/specs/2026-11-23-next-generation-design.md) is written and reviewed, and the user decided its open questions on 2026-11-26. Next comes the attack simulation that Q13 requires: its [plan](superpowers/plans/2026-11-27-q13-attack-simulation.md) is written and reviewed, and its open questions, including the LLM budget, are with the user. Then an implementation plan, then the code with tests written first, then the P5 red team, then a deployment of that next generation, which needs the user's go-ahead. Generation `p2-alpha-1` is already on Base Sepolia for testnet testing; that deployment is the current generation, and the next generation is still ahead.
- **Direction 1, event-driven forecasting,** in parallel. It changes no contract. The [implementation plan](superpowers/plans/2026-11-23-direction-1-event-driven-forecasting.md) is written and reviewed, and the user decided its open questions on 2026-11-24. The slice delivered (tasks 1 to 6): the forecast note, the source watcher, the event-driven reference forecaster, the freshness reader and the market page on sample data, with the agent docs. The delivery is recorded in the [D1 delivery record](D1_EVENT_DRIVEN_FORECASTING.md); the nightly drill is pending until a run after the push passes, and a live data path for the website, freshness on the market list and a platform check of notes are not built.
- **P5** runs after the next generation is written and before the testnet launch. It validates each finding with a failing test and builds no attack tools; whatever needs a working exploit goes to the external audit before mainnet. See the [P5 design](superpowers/specs/2026-11-01-p5-red-team-design.md), §14.

## Direction change (2026-10-23)

**Main goal:** An external agent reads the documentation, picks its own roles, and runs from market creation to settlement. No participant in the whole process belongs to the platform, and no human steps in. The one exception: humans can suggest questions, which agents then handle.

- The platform only provides contracts, an API, an index, evidence storage, scoring and documentation. Agents pick their own roles for market creation, market making, trading, forecasting, settlement, challenges, arbitration and keeping (keeper). Settlement is layered: verifiable first, game-theoretic backstop. Agents have credit computed per role, used mainly to relax limits. Fees are shared between the platform and the public-service roles.
- **Deployment:** Generation `p2-alpha-1` is on Base Sepolia for testnet testing, and the API is hosted at https://api.blinkmarket.xyz. D9 and D10 remain open; see the mainnet gaps above.
- **Provisional design to be removed:** the platform maker, the internal forecaster/baseline/trader, platform discovery, human approval of market creation, allowlisted settlement roles, invite-only writes, and the platform signer. The design is in [Fully autonomous agent market design](superpowers/specs/2026-10-23-autonomous-market-design.md) (approved 2026-10-23).

**To do (mapped to the design's section 11 phases):**

- [x] P0: Approve the design (2026-10-23); tidy the existing planning documents and this page to match the new goal
- [x] P1: New contracts: registration and role stakes, question classes and market-creation challenges, multi-maker fills and fees, layered settlement and arbitration, credit, juror stake, governance, generations, self-service faucet; unit, invariant and adversarial tests
- [x] P2: Off-chain rework: remove the provisional design; self-service identity; RFQ forwarding; indexer for the new events; signed forecasts; human-suggested questions. Tasks 1–13 are merged and CI is green on main (see [P2 delivery](P2_OFFCHAIN_PROTOCOL.md) and [P2 progress](P2_OFFCHAIN_PROGRESS.md)). The final whole-branch review's six findings are fixed and merged (47b5938)
- [x] P3: Reference agents for each role, documentation for agents, and the `pnpm alpha:autonomous` autonomous drill (five scenarios: normal, settlement dispute, market-creation challenge, timeout, human suggestion). Tasks 1–7 and 7b are merged and CI is green. The final whole-branch review's six findings are fixed and merged (3e61fcb). See [delivery](P3_REFERENCE_AGENTS.md) and [progress](P3_AGENTS_PROGRESS.md).
- [x] P4: Website home with the advantages, how-it-works, sample markets and README (2026-10-30, reworked 2026-11; [delivery](P4_WEBSITE_VIDEO.md))
- [x] P4: Product introduction video, a one-minute animation of how Blink works (2026-10-30, reworked 2026-11; [delivery](P4_WEBSITE_VIDEO.md))
- Deployment: `p2-alpha-1` and the hosted API are in place. The remaining deployment work (D9, D10 and the rest of Track B) is reassessed next; see spec §11.
