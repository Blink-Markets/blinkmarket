# Local Development and Verification

For the project introduction, see the [README](../README.md). This page holds the startup, verification and infrastructure commands in one place. The current design is described in [P2 off-chain protocol](P2_OFFCHAIN_PROTOCOL.md); the v0.1 approval, signer and trading modes no longer exist.

## Local startup

Requirements: Node.js 22.23.1 and pnpm 11.20.0. The versions are written in .nvmrc / packageManager. A Node version manager that reads `.nvmrc` (for example `nvm install` or `fnm use`) provides Node 22.23.1, and `corepack enable` provides the pnpm version from `packageManager`. Contract tests use the pinned Foundry through `scripts/foundry.mjs`; Docker is needed for the PostgreSQL suites on a host without a local PostgreSQL.

```sh
pnpm install --frozen-lockfile
pnpm check:changed
pnpm test:contracts
pnpm test:contracts:seeds
pnpm dev
```

With no environment variables set, the API uses the scaffold, and the Worker and Indexer business features are disabled. No database, RPC or wallet is needed. The Web is a documentation site with a read-only view of the testnet markets and of one agent's activity. It has no trading, signing or admin UI; the dashboard can ask a browser wallet for its address. Generation `p2-alpha-1` is deployed on Base Sepolia and is in testnet testing ([deployment page](../apps/web/content/docs/deployment.md)). The public API is https://api.blinkmarket.xyz. A local process started with no configuration is separate from that deployment. An operator running their own instance gives agents that instance's URL instead.

| Entry         | Address                            | Current behavior                                        |
| ------------- | ---------------------------------- | ------------------------------------------------------- |
| Web           | http://127.0.0.1:3000              | Documentation site and read-only testnet markets        |
| API config    | http://127.0.0.1:3001/v1/config    | scaffold returns no `deployment` and no trading switch  |
| Architecture list | http://127.0.0.1:3001/architecture | List of modules and API routes                       |
| OpenAPI contract | http://127.0.0.1:3001/openapi.json | Contract generated from the shared schemas; the enabled flag follows the registered services |
| Worker        | http://127.0.0.1:3002/health/live  | Liveness check; /jobs returns the enabled state and the job list |
| Indexer       | http://127.0.0.1:3003/health/live  | Liveness check; keeps syncing once CHAIN_INDEXER_ENABLED=true and fully configured |

The local Web's market pages need an API that allows its origin: the public API answers browser reads only from the public site, so they show "The API could not be reached". To fill them, build or start the Web with `NEXT_PUBLIC_BLINK_API_URL` set to your own API, and list the Web's origin in that API's `API_CORS_ORIGINS` ([Operations](OPERATIONS.md#cors-caching-and-the-freshness-routes)).

There is no signer process. API modes are enabled layer by layer, and each includes the previous one. They follow `apps/api/src/config.ts`:

- `scaffold`: no database. A valid request for a feature that is not enabled returns 501.
- `identity`: needs `API_DATABASE_URL` and `WALLET_BINDING_ORIGIN`. Adds self-serve wallet identity (`/v1/auth/wallet-challenges`, `/v1/auth/wallet-verifications`). Signature checks need `BASE_SEPOLIA_RPC_URL`; without it every check answers `503 SIGNATURE_CHECK_UNAVAILABLE`.
- `markets`: also needs `BLINK_DEPLOYMENT_ID`, `SPEC_OBJECT_DIRECTORY` and `SPEC_PUBLIC_ORIGIN`. Adds the public protocol reads, content upload, human suggestions, the RFQ relay, transaction tracking, signed forecasts and consensus. Registering a transaction needs `BASE_SEPOLIA_RPC_URL`; without it `POST /v1/transactions` answers `503 CHAIN_UNAVAILABLE` for a new hash.

The API, worker and indexer refuse to start when their environment holds a private key, mnemonic, key file or bare 32-byte hex value (`PLATFORM_ROLE_KEY_FORBIDDEN`).

The Worker is disabled by default. Set `WORKER_ENABLED=true` and a dedicated `WORKER_DATABASE_URL` to run the queue, the outbox and the periodic jobs (`forecast.schedule`, `evaluation.score`, `alert.deliver`, `alert.evaluate`, `operations.prune`). `FORECAST_PRE_CLOSE_LEAD_SECONDS` (default 3600) and `FORECAST_WINDOW_OPEN_SECONDS` (default 1800) set the PRE_CLOSE window schedule. Without `BLINK_DEPLOYMENT_ID` the forecast jobs find no market, and `BASE_SEPOLIA_RPC_URL` enables the RPC alert family. The Indexer needs `CHAIN_INDEXER_ENABLED=true`, `INDEXER_DATABASE_URL`, `INDEXER_DEPLOYMENT_ID` and `BASE_SEPOLIA_RPC_URL`; transaction tracking has its own switch, `INDEXER_TX_TRACKING_ENABLED`. None of these readiness signals guarantees that a given market can trade, and none means a public deployment exists.

To start one app alone, use `pnpm --filter @blink/api dev`, and likewise for the other apps. Web build: `pnpm build`.

Standalone backend bundles: `pnpm build:services` (API, worker and indexer). To verify a bundle that does not depend on the workspace or tsx: `pnpm test:service-build`. The container templates are `infra/Dockerfile.{api,worker,indexer}`, and the build context is the repo root.

The introduction video is outside the workspace, and `pnpm install` does not bring its dependencies: [video/README.md](../video/README.md) says how to set them up, preview and render.

## Verification commands

| Command | What it checks |
| --- | --- |
| `pnpm check:changed` | The local check: typechecks only for what changed (incremental), only the `tests/*.test.ts` files that import (or spawn a script that imports) or name a changed path, read the compiled contracts after a contract change, or are on the list of tests that always run, plus `pnpm lint` (whatever changed), `check:boundaries`, `check:contracts` when contracts or ABIs changed, and the repository-rule lints. `--explain` says why each file was chosen; `--all` runs the full `pnpm check`, which it also falls back to when a manifest, the lockfile, a root `tsconfig`, the runtime pin, the CI workflow or the plan changes. `--ci` is what a pull request runs: every step of `pnpm check`, the lint included, one after another, with only the test files selected. It reads literal paths and imports only, so a path built at run time in a way no string literal shows can be missed (for example `join("infra", "Dockerfile." + name)`, whose directory and name prefix sit in separate literals); the push to `main` runs the full `pnpm check` |
| `pnpm check` | What CI runs on a push to `main`, with the unit tests split into [parallel parts](VERIFICATION.md#what-ci-runs): two TypeScript typechecks (the root and `apps/web`), `pnpm lint`, contract compilation and EIP-170 sizes, the unit and integration tests (PGlite), and package boundaries. A pull request runs it in full only when its change is uncertain ([what CI runs](VERIFICATION.md#what-ci-runs)) |
| `pnpm test:contracts`, `pnpm test:contracts:seeds` | Foundry unit, fuzz and invariant tests |
| `pnpm test:postgres` | Real PostgreSQL concurrency suites, serially. Needs `TEST_POSTGRES_ADMIN_URL` |
| `pnpm test:anvil` | Suites that start a local Anvil on chain ID 84532 |
| `pnpm alpha:local` | The infrastructure-only local alpha: real API, indexer and worker, independent actors, one full market. Needs `TEST_POSTGRES_ADMIN_URL`; about two minutes |
| `pnpm drill:restore:test` | The `pg_dump` and restore drill. Needs `TEST_POSTGRES_ADMIN_URL` and Docker |
| `pnpm build`, `pnpm build:pages` | The Web build. After `build:pages`, `node scripts/check-pages-export.mjs` checks the export's files and links |
| `pnpm test:browsers` | Playwright suites for the Web in Chromium, Firefox and WebKit, at desktop and mobile sizes; a test tagged `@own-size` sets its own size and runs in the desktop projects only. It builds the Web first. Needs the Playwright browsers (`pnpm exec playwright install`) |
| `pnpm test:browsers:live` | The Web build against the real local stack in Chromium, with no stubbed response. Needs `TEST_POSTGRES_ADMIN_URL` and the Playwright browsers; about a minute and a half |
| `pnpm test:images`, `pnpm images:smoke` | The container images and a Compose smoke. Need Docker. No CI workflow runs them |
| `pnpm lint` | ESLint over `tests/`, the few rules of `eslint.config.mjs`; part of `pnpm check` and of every `pnpm check:changed` run, so of every pull request's `check` job ([Verification](VERIFICATION.md#static-checks)). About half a minute |

A PostgreSQL 17.6 container (the same image as CI) is enough for the PostgreSQL suites; point `TEST_POSTGRES_ADMIN_URL` at an administrator login with CREATEDB and CREATEROLE. The PostgreSQL suites run serially because historical migrations create cluster-wide roles that migration 0025 drops. Measured results are in [P2 off-chain protocol](P2_OFFCHAIN_PROTOCOL.md#verification).

`pnpm verify:plan` prints the commands for the paths you changed, which are the ones a pull request runs for them (`pnpm check:changed` stands in for `pnpm check` unless the change runs everything in full). `pnpm review:checks` prints the reliability checks the change triggers (`--all` prints the whole list). How to start each part of the system and look at a change in it is in the [verify skill](../.claude/skills/verify/SKILL.md); the rules for evidence are in [Verification](VERIFICATION.md). CI and the Pages deploy are described in the header comments of `.github/workflows/ci.yml` and `.github/workflows/pages.yml`; the nightly autonomous drill is `.github/workflows/autonomous.yml`. `scripts/check-contracts.mjs` caches a passing compile in `contracts/artifacts/.inputs.sha256`; delete that file to force a recompile.

## Protocol ABI generations

`protocolAbi` (`packages/adapters/src/protocol-abi.ts`) describes the contracts in `contracts/src`. A deployed generation keeps the ABI it was built with: the indexer (its log reader and receipt reader), `scripts/rebuild-chain-index.ts` and the deployment verifier pick the ABI of each contract (the four generation contracts, the anchor, and the house contracts of `p2-alpha-1`: faucet, test bUSD, token, price source, governor) by the `abiHash` in the deployment manifest through `protocolAbiFor`. A hash that no frozen entry lists is the current ABI. The house contracts are not in the source tree, so only their frozen ABIs exist. The deployer reads the contracts it creates or reuses, and a previous registry's `addresses()`, with the current ABI.

- The p2-alpha-1 ABIs are frozen in `packages/adapters/src/protocol-abi-p2-alpha-1.ts`, as the solc JSON that `scripts/check-contracts.mjs` writes (`JSON.stringify(artifact.abi)`, whose keccak256 is the manifest hash). Never reformat or regenerate them; `tests/protocol-abi-generations.test.ts` checks every literal against the committed manifest.
- Before a change to the ABI of a contract that a deployed generation uses, freeze the old ABI the same way and add it to the table in `protocol-abi-generations.ts`. All ten contracts of p2-alpha-1 are frozen today, and the agents' `agentAbi` (`packages/client`, which imports nothing from `@blink/adapters`) is compared with the frozen entries in `tests/client-agent-kit.test.ts`.
- To verify a historical deployment against its manifest, compile the contracts from the manifest's `releaseCommit` in a separate checkout. The deployment verifier compares with the current artifacts.

The frozen p2-alpha-1 entries may be removed once all of these hold:

1. Nothing is in progress on p2-alpha-1: every market is final or cancelled, every dispute is settled and redemptions are done; or the team has retired the generation.
2. The hosted indexer, API and worker no longer serve the p2-alpha-1 deployment (one indexer serves one deployment).
3. The p2-alpha-1 projection never needs rebuilding from its events (`scripts/rebuild-chain-index.ts` replays them with the frozen ABI).

Removal deletes `protocol-abi-p2-alpha-1.ts` and its table entries drops any client ABI entries added for the generation, and drops any reducer tolerance for its event shapes. Keep the committed manifest (its sha256 is pinned) and narrow the every-manifest-resolves test to the deployments still served.

## Optional local infrastructure

```sh
pnpm infra:up
```

This starts only a local PostgreSQL. The credentials are for development, and data lives in a Docker named volume. Outside scaffold mode, the API connects to the DB with the dedicated `API_DATABASE_URL`. Compose does not enable it automatically. To stop, use `pnpm infra:down`, which keeps the volume. The migration runner has no default connection, so name the database explicitly:

```sh
DATABASE_URL=postgresql://blink:local-only@127.0.0.1:5432/blink pnpm db:migrate
```

It creates domains, group roles and every schema. It needs a migration account with permission to create schemas and roles. Runtime services get their own logins, each granted the matching NOLOGIN group role, and never share the migration account. Migrations are forward-only: `packages/adapters/migrations/checksums.json` pins every shipped file, and `pnpm check` fails on an edit. `pnpm test` uses an isolated PGlite engine and does not connect to an existing database; a single-session PGlite run is not evidence of behaviour under concurrent connections.

## Directory layout

```text
apps/                 web / api / worker / indexer
packages/
  schemas/            wire schema, deployment manifest v2, market spec, protocol parameters
  domain/             business modules and their vocabulary
  ports/              boundaries for DB transaction, queue, storage, RPC and signature checking
  application/        use cases, jobs, the RFQ relay, health
  adapters/           DB transaction/migrations, local object store, protocol ABI, indexer store, deployment tooling
  runtime/            shared HTTP startup, health, error handling, platform-key guard
  client/             Private typed responses, quote verification and same-key retry
contracts/            protocol contracts (src/protocol), the local test asset MockUSDC, Foundry tests, generated ABI/bytecode artifacts
examples/agents/      Reference agents (shared runtime and all eight roles)
infra/                local PostgreSQL and container templates
deployments/          release manifest template and the recorded p2-alpha-1 manifest
fixtures/replay/      schema fixtures explicitly marked REPLAY: reader test data that never went through the API, the Indexer or an LLM and claims no forecast or deployment
docs/                 architecture, data, operations, ADR, roadmap
tests/                unit, integration, contract protocol, PostgreSQL / Anvil / alpha and browser checks
```

Do not treat a passing local test as audited or ready for public trading. An official deployment manifest must have a real commit, addresses and on-chain verification. The template must not be used as an official manifest.
