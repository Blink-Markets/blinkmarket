# Blink contracts

The repo holds one non-upgradeable contract set, the P1 protocol in `src/protocol/`, plus the local test asset `src/testing/MockUSDC.sol`. The chain ID is fixed at 84532, and local tests use the same ID.

- **P1 protocol:** registered identity, self-service role stakes, multi-maker RFQ (EOA and ERC-1271 contract-wallet makers), credit, market-creation challenge, snapshot commit/reveal arbitration, doubled-stake appeals, fee distribution, a seven-day juror reward stream and a forecast-root anchor. The four generation contracts are deployed in order at predicted addresses, and their addresses are fixed in the constructors. There is no owner, admin, pause, initialiser or upgrade entry point, and no governance, faucet, platform token or price source: collateral and juror stake are shares of one vault. For the full delivery, parameters and known limitations see the [P1 delivery record](../docs/P1_PROTOCOL_CONTRACTS.md). The P2 deployment tooling plans, deploys and verifies a generation locally (see [P2 off-chain protocol](../docs/P2_OFFCHAIN_PROTOCOL.md)). Generation `p2-alpha-1` is deployed on Base Sepolia and is in testnet testing; addresses are on the [deployment page](../apps/web/content/docs/deployment.md). Its faucet, test bUSD, platform token, price source and governor are no longer in the source tree; their ABIs stay frozen in `packages/adapters`, and their source is in the release commit its manifest names.
- **`MockUSDC`:** a six-decimal ERC-20 that anyone can mint. It stands in for Circle's USDC on a local chain and is never deployed publicly; on Base Sepolia the vault of a new generation is built on Circle's USDC.
- **`MockYieldVault`:** an ERC-4626 vault for the testnet, 18-decimal shares over a 6-decimal asset, a price that only rises at a fixed rate from a reserve, and no owner.
- **Removed from the source tree:** the v0.1 `BlinkMarket` contract, its interface, fixed roles and tests were deleted in P2 Task 5.

Pinned tools: Solidity 0.8.30, OpenZeppelin 5.6.1, Foundry 1.7.1, EVM Cancun, optimizer 200, viaIR. Foundry is version-locked through npm and needs no global install; the first native compile downloads the pinned solc.

Run from the repo root:

```sh
pnpm check:contracts
pnpm test:contracts
pnpm test:contracts:seeds
node --import tsx --test tests/protocol-artifacts.test.ts
pnpm check:boundaries
```

`check:contracts` compiles the contracts, writes the ABI, ABI hash, creation bytecode and its hash to `contracts/artifacts/`, and checks that runtime bytecode does not exceed the EIP-170 limit of 24,576 bytes. The artifacts are not committed. The ABI test scans every concrete contract in `src/protocol`; only the settlement hooks `setProposed` and `setDisputed` on the markets are exempt.

`test:contracts` covers the P1 unit and fuzz tests, a real generation lifecycle, malicious collateral, contract-wallet makers, the forecast Merkle proofs and independent ghost-ledger invariants. `test:contracts:seeds` runs `ProtocolInvariantTest` with seeds 0x01 and 0x02 each; every invariant runs 128 runs x 64 operations. Each run forces the remaining markets, fee shares, redemptions and vote unlocks to complete, then checks that escrow returns to zero and that the contracts are solvent.

Run through the package scripts or `scripts/foundry.mjs`, so that the original npm wrapper does not swallow a child's failure exit code. CI already uses the fixed runner. There is no `pnpm replay` any more; the end-to-end drill with real contracts is `pnpm alpha:local`, and the autonomous-agent drill belongs to P3.

The P1 `getDispute` returns the current round. The commitment and `settleVote(disputeId, round, juror)` use `currentRound` (it increments on every reopen and appeal), while `appealRound` is the index for the quorum and credit parameters. Settle all losers of the same appeal level first, then claim the stake reward of coherent jurors; credit for the final round waits for `finalizeDispute`. After a timeout, votes that are not yet settled are only unlocked. The collateral reward goes through the seven-day stream and cannot be claimed in full at notify time.

A real deployment must check the manifest, the ABI and runtime bytecode hashes, the address getters and the collateral; the 6-decimal precision alone is not enough to identify the asset. `proposedOutcome` and `finalOutcome` must be read together with the state to know whether they exist. The test parameters are not the production economic parameters. Testnet assets have no real value, and the contracts have not had an external security audit.
