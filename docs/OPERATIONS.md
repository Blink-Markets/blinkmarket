# Operations and deployment design

After P2 the platform runs three backend processes (API, indexer, worker) plus the documentation site, and migrations 0001–0037 (there is no 0021). It holds no key and plays no market role. For what was removed, see [P2 off-chain protocol](P2_OFFCHAIN_PROTOCOL.md); for the architecture, see [Architecture](ARCHITECTURE.md). Generation `p2-alpha-1` is deployed on Base Sepolia and is in testnet testing ([deployment page](../apps/web/content/docs/deployment.md)). The public API is https://api.blinkmarket.xyz. An operator running their own instance gives agents that instance's URL instead. The deployment target below is a design, and the v0.1 procedure in the [Deployment runbook](DEPLOYMENT_RUNBOOK.md) is historical.

## What runs today

`pnpm dev` starts the Web app, API, worker and indexer on loopback hosts. The API defaults to the scaffold, and the worker and indexer business functions are disabled by default, so nothing connects to a DB or RPC before it is configured. For how to enable them, see [Local development](DEVELOPMENT.md). Once configured fully, the wiring that is implemented includes:

- **API.** Modes `scaffold`, `identity` and `markets`. `markets` serves self-serve wallet identity, public protocol reads, hash-addressed content, human suggestions, the RFQ and quote relay, transaction tracking and signed forecasts. Signature checks go through the RPC; they never sign.
- **Worker** (with `WORKER_ENABLED=true` and a dedicated DB login). It consumes the durable queue and the outbox and runs five job types: `forecast.schedule` (opens and closes forecast windows and stores their Merkle roots, every 30 seconds), `evaluation.score`, `alert.deliver`, `alert.evaluate` and `operations.prune`. Alerts go through a stdout, file or webhook sink, are retried and can arrive more than once; one that still fails 24 hours after it was queued is given up (see [Alert delivery](M5_ALERTS.md), partly historical). They are produced from real conditions by `alert.evaluate` every minute: RPC failure (reuses `BASE_SEPOLIA_RPC_URL`), indexer lag, DEAD jobs, undistributed fees on a FINAL market, a hard deadline further away than the market's class allows, a restarted dispute round near the hard deadline, and a keeper transition more than 600 seconds overdue, plus `pause` from the legacy pause projection. Each condition is one episode: OPEN when it starts, CLEARED when it ends. When the source cannot be read, that family produces neither.
- **Indexer** (with `CHAIN_INDEXER_ENABLED=true` and dedicated DB, RPC and deployment settings). It keeps syncing the protocol generation's blocks, events and projections and handles reorgs. Transaction tracking has its own switch.
- **Keys.** The API, worker and indexer refuse to start with a private key, mnemonic, key file or bare 32-byte hex value in their environment. The platform's keeper, faucet and trader are gone: any agent may call the permissionless steps.

`pnpm build:services` produces `dist/services/{api,worker,indexer}.mjs`, the operator tool bundles and the migrations, and `pnpm test:service-build` verifies the standalone bundles. `infra/Dockerfile.{api,worker,indexer}` each build one multi-stage image per service; the images are non-root and contain no npm, yarn or corepack at run time. `infra/compose.alpha.yaml` and `pnpm images:smoke` run the services with local containers (see [Service images](M5_SERVICE_IMAGES.md)). `pnpm deploy:preflight <env-file>` is an offline env check. The supply-chain release process has not been accepted. The deployment status recorded above is the generation on Base Sepolia.

`pnpm check` runs three TypeScript typechecks, the lint of the tests, contract compilation, the Node unit and integration tests and package boundaries. `pnpm test:contracts` runs the Foundry suites. `pnpm alpha:local` uses a dedicated local PostgreSQL and Anvil to run the infrastructure-only local alpha. `pnpm drill:restore` rehearses locally a `pg_dump` backup and a restore into a new database (see [Restore drill](M5_RESTORE_DRILL.md), partly historical). None of this equals a public deployment, backup and restore in a hosted environment, or a security audit.

## Target topology (design only)

A single-region application host runs the API, worker and indexer. The Web app can share the host or be hosted. There is one managed PostgreSQL, a private S3-compatible bucket (the adapter is not implemented; the content store is a local directory today) and a primary and a backup Base Sepolia RPC. Do not use Kubernetes at first. Until the load is known, do not prepay for multi-region infrastructure. The vendors, quotes and region are to be confirmed before any deployment, and no monthly fee is invented here. A first test deployment on AWS is planned in [AWS deployment plan](AWS_DEPLOYMENT_PLAN.md); its step 1 records the AWS access already set up.

The local Compose is for PostgreSQL development only. A production image must update patches, pin digests, scan, and keep a manifest.

## Service identity matrix

| Identity | DB / network | Key |
| --- | --- | --- |
| Web | The static site has no server side and holds no key. Where a page reads data, it does so from the visitor's browser with keyless `GET` requests to the public API, which must list the site's origin in `API_CORS_ORIGINS` (see [CORS, caching and the freshness routes](#cors-caching-and-the-freshness-routes)) | None |
| API | Business DB privileges (`blink_api`), RPC for signature checks and index health | None |
| Worker | Job, forecast-root and scoring grants (`blink_worker`) | None |
| Indexer | RPC, chain and protocol projection tables (`blink_indexer`) | None |
| Operator tools (deploy, register, restore) | Separate administrator credentials, used only for the command that needs them | The deployer key is read only by `pnpm contracts:deploy --broadcast`, and never mounted into a service |

No platform process holds a market role or a role key.

## Deployer and treasury

A deployment uses one address to deploy and a different address as the treasury. `pnpm contracts:deploy` refuses a shared deployer and treasury unless `--allow-shared-treasury` is passed explicitly, and that flag is the only override (see [P2 off-chain protocol](P2_OFFCHAIN_PROTOCOL.md#deploy-tooling)).

- **Deployer.** For each new generation, use a dedicated EOA for `--deployer`. It holds only what the deployment needs: gas, and for a new vault 101 units of its asset, which the vault takes as seed and reserve (`--shared-from` reuses a vault and needs gas only). It is retired after the broadcast and is never mounted on any service host.
- **Treasury.** For `--treasury`, use a separate multisig (for example a Safe), so that no single key's compromise or loss controls the treasury.
- **`p2-alpha-1` today.** On Base Sepolia, this generation uses one EOA as both deployer and treasury. The treasury is immutable in `BlinkRegistry` and `BlinkJurors` (set in the constructor, with no setter), and `BlinkMarkets` reads it from the registry. Separating the two therefore takes effect with the next generation; it cannot be changed on `p2-alpha-1`.

## Juror role

The `JUROR` role is permissionless. It is meant to be filled by regular external users, not by the platform: the platform holds no role keys and runs no market role.

During early testnet bootstrapping, operator-run test agents with their own keys kept off the platform host may temporarily stake BLINK, so that markets can be created and disputes tested. They leave once enough external user stake is in place:

1. `requestUnstake` reduces the stake and starts the cooldown (172800 seconds on `p2-alpha-1`). It reverts with `UnstakeBreaksSecurity` if the stake that remains would no longer cover the open payouts at the security multiple.
2. `withdrawUnstaked` pays out after the cooldown. It reverts with `CooldownActive` before the cooldown ends and with `OpenVotes` while the juror still has a vote in an unsettled dispute.

The test agents are not a platform role and use no platform key. Their keys never sit on the API, worker or indexer host.

## Release manifest

`deployments/base-sepolia/manifest-vault.template.json` is an undeployed manifest v2 template for a new deployment (an anchor and a vault); `manifest.template.json` next to it has the shape of `p2-alpha-1`, with its house contracts. Neither can serve as runtime config. A real deployment needs schema validation (`parseProtocolDeployment`), a hard limit of chainId=84532, address, bytecode and ABI hashes, the deployment blocks, commit and compiler, and the generation's parameters. A new deployment gets a new `deploymentId`, and the API, worker and indexer all compare against it. The parser rejects a v1 manifest with `HISTORICAL_V1_MANIFEST`. Generation `p2-alpha-1` is the deployment on Base Sepolia; its addresses are on the [deployment page](../apps/web/content/docs/deployment.md).

Mainnet is forbidden, and is rejected even if env says 8453. `pnpm contracts:deploy` is a dry run by default. Only with `--broadcast` does it read the deployment key and send transactions. `p2-alpha-1` was deployed with it; the present version, which also creates the vault, has been verified only on a local Anvil (chain ID 84532). For its usage and checks, see [P2 off-chain protocol](P2_OFFCHAIN_PROTOCOL.md#deploy-tooling); [M5 deployment tooling](M5_DEPLOYMENT_TOOLING.md) is the v0.1 record.

## Health and observability

- live only means the process can respond. The API's `/v1/health` and `/health/ready` use the same public readiness decision: ready is 200, otherwise 503. In the P2 modes it reports only what the process can know; it does not guarantee that any market can trade.
- Worker readiness only reflects whether the work loops are running. The indexer's chain index state is reported at `/health/chain-index`.
- The index is stale when its latest block timestamp trails the chain head by more than 30 seconds. Every identity-acting write then fails with `503 INDEX_STALE` and the relay stops, but nothing on the contracts is affected.
- Security bound. A slash cannot be refused, so it can push the open payouts above the bound that `createMarket` and `requestUnstake` check (R17). Operators should watch the ratio `jurors.attackCostMicros() × 10000` to `markets.openPayoutTotal() × securityMultipleBps` and alert as it nears 1 (below 1 the bound is broken), so there is time to add stake or stop opening markets before a slash tips it over.
- Logs do not record API keys, private keys or provider secrets. Audit records actor, reason and hashes.
- Worker shutdown stops the schedules and the work loops, waits for work in flight and closes the pool. The indexer stops its observation loops.
- The admin read routes (`/v1/admin/*`) and `pnpm ops:status` remain in the code, but no key can carry the `admin` scope (P2 Task 6), so they cannot be used.

## CORS, caching and the freshness routes

The website is a static export, so a page that shows real testnet data would read the public API in the visitor's browser. Two settings and one caching rule make that work; all three are public-read settings, and none involves a key.

**Two public routes** answer how fresh a market's forecasts are. Both are keyless `GET` routes, computed on the server with the same functions as `@blink/client` (the client's `getMarketFreshness` stays as the reference that a reader can run without trusting the server). They are described in the generated [API index](../apps/web/content/docs/api.md) and the [D1 delivery record](D1_EVENT_DRIVEN_FORECASTING.md#live-data).

- `GET /v1/markets/<market id>/freshness?windows=N`: one market, up to 60 closed windows (default 30), with the consensus and the sources reported as changed in each window.
- `GET /v1/markets/freshness?ids=1,2,3&windows=N`: up to 20 markets for a list, over 4 or 10 windows (default 4).

**API settings**

| Variable | Meaning |
| --- | --- |
| `API_CORS_ORIGINS` | Optional. Comma-separated browser origins that may read the public routes. Unset means `https://blinkmarket.xyz`; an empty value turns CORS off. Each entry is one exact origin (`https:`, or `http:` on a loopback host): no `*`, no path, no trailing slash, no wildcard host, no duplicate. Anything else stops the API at start with `INVALID_API_CORS_ORIGINS`, and `pnpm deploy:preflight <env-file>` refuses it first. |
| `API_PUBLIC_READ_LIMIT` | Optional, `capacity,refillPerSecond`. The per-client-IP token bucket for public reads; unset means `60,1` (a burst of 60, then one a second). Each request takes one token whether or not a cache answers it. An invalid value stops the API at start with `INVALID_API_PUBLIC_READ_LIMIT`. |

**What CORS covers.** Only `GET` (and `HEAD`) routes that need no key, for example `/v1/deployment`, `/v1/markets`, `/v1/markets/<market id>`, the forecast reads, `/v1/content/<hash>` and the two freshness routes. On such a route:

- A request from a listed origin gets `Access-Control-Allow-Origin` with that exact origin (never `*`) and `Access-Control-Expose-Headers: Retry-After`, so a page can read the wait of a 429. The headers are also on the 429 itself.
- Every response of such a route carries `Vary: Origin`. A request from another origin, or with no `Origin` header (any non-browser client), gets no allow-origin header and is served as before.
- There is no `Access-Control-Allow-Credentials`: the site sends no cookie and no `Authorization`.
- A preflight `OPTIONS` request is answered `204` with `Access-Control-Allow-Methods: GET, HEAD, OPTIONS` and `Access-Control-Max-Age: 600`, and with no `Access-Control-Allow-Headers`, so a browser that wants to send a custom header refuses to. The public reader sends none.
- Nothing else has a CORS header: no `POST`, no keyed route, not `/v1/health` or `/health/ready`.

**Caching.** A `200` from either freshness route is `Cache-Control: public, max-age=60`, and the API computes each market at most once every 30 seconds, so what a visitor sees is up to about 90 seconds old (about 150 when a note was uploaded after its first lookup). Every other status is `no-store`. A busy API answers `503 CONTENT_UNAVAILABLE` with `Retry-After: 1`. `/v1/markets` and `/v1/deployment` send `no-store`. At the edge, the only cache rule is for `/v1/content/*`; the freshness routes and the other `/v1/markets` routes get no cache rule, because the API already caches them, the per-IP limit is enforced at the origin, and a cache that ignores `Vary: Origin` can hand the site an answer without the CORS header it needs (see [AWS deployment plan](AWS_DEPLOYMENT_PLAN.md)). Revisit only if the origin shows load that the API's own caches do not absorb.

### Operations checklist

Nothing here needs a secret. `<market id>` is any id from `GET https://api.blinkmarket.xyz/v1/markets`. Do the steps in order, and stop and report at the first mismatch. Record of runs: gate G1 on 2026-12-11 confirmed only that the freshness routes answered `200` with the allow-origin header for the site's origin, with the API rebuilt from commit `c8d72f2`; the other steps were not recorded. Run it again after any change to the API image, the proxy or the edge rules.

### A. Configuration (API host)

1. Deploy the API image built from the commit under test, by the release process used for any API change. The platform holds no key.
2. In the API's environment file, set `API_CORS_ORIGINS=https://blinkmarket.xyz`. That is also the default when the variable is absent, so setting it only makes the choice visible in the deploy record. Use no wildcard, no `www` origin (it redirects to the root), no trailing slash.
3. Run `pnpm deploy:preflight <env-file>` on the file. It must pass.
4. Restart the API. The proxy needs no change, but confirm that it adds no `Access-Control-*` header of its own: two sets of CORS headers make a browser refuse the response.
5. At the edge, add no cache rule for `/v1/markets/*` or `/v1/markets/freshness`. The only cache rule stays `/v1/content/*`.

### B. Checks from outside the host

1. Freshness route, allowed origin: `curl -sSI -H 'Origin: https://blinkmarket.xyz' 'https://api.blinkmarket.xyz/v1/markets/<market id>/freshness'`. Expect `HTTP/2 200`; `access-control-allow-origin: https://blinkmarket.xyz`; `access-control-expose-headers: Retry-After`; `vary: Origin` (it may list more fields); `cache-control: public, max-age=60`; `cf-cache-status: DYNAMIC` (`HIT` or `MISS` means an edge cache rule exists: remove it); no `access-control-allow-credentials`.
2. The same request with `-H 'Origin: https://example.com'`. Expect `200`, no `access-control-allow-origin`, and `vary: Origin` present.
3. The same request with no `Origin` header. Expect `200` and no `access-control-allow-origin`.
4. Preflight: `curl -sSI -X OPTIONS -H 'Origin: https://blinkmarket.xyz' -H 'Access-Control-Request-Method: GET' 'https://api.blinkmarket.xyz/v1/markets/<market id>/freshness'`. Expect `204`; `access-control-allow-origin: https://blinkmarket.xyz`; `access-control-allow-methods: GET, HEAD, OPTIONS`; `access-control-max-age: 600`; no `access-control-allow-headers`.
5. Batch route: `curl -sSI -H 'Origin: https://blinkmarket.xyz' 'https://api.blinkmarket.xyz/v1/markets/freshness?ids=<market id>'`. Expect the same headers as step 1.
6. The list and the market routes: `curl -sSI -H 'Origin: https://blinkmarket.xyz' 'https://api.blinkmarket.xyz/v1/markets'` and the same for `.../v1/markets/<market id>`. Expect the allow-origin header, `vary: Origin` and their existing `cache-control: no-store`.
7. A route that is not a public read has no CORS header: `curl -sSI -H 'Origin: https://blinkmarket.xyz' 'https://api.blinkmarket.xyz/v1/health'` must show no `access-control-allow-origin`.
8. Optional, and it spends the burst: over 60 quick requests to `/v1/markets`, the first `429` must carry `access-control-allow-origin`, `retry-after` and `cache-control: no-store`.
9. From two different networks, the `429` count must be per real client IP, not per proxy (see the trusted-proxy notes in the [AWS deployment plan](AWS_DEPLOYMENT_PLAN.md)).

### C. Report

Report the status line and the headers listed above for steps 1 to 7, as text, on the tracking issue (#33). Do not post cookies, tokens or the contents of an environment file.

If the checklist fails after a site that reads the API is live, the pages that read it show their error state and the rest of the site works. Fix the API; nothing in the site needs to change.

## Incidents and backup

The contracts are not upgradeable and have no pause. In a security incident all the platform can do is stop API relaying, announce on the website and in the documentation, and publish a new deployment (a new generation). Old markets run to completion under their old rules. Take a daily DB backup, with object-store versioning and retention. The local rehearsal is the `pg_dump` and restore drill ([Restore drill](M5_RESTORE_DRILL.md)); `p2-alpha-1` is served by a hosted public API at https://api.blinkmarket.xyz, but this repository records no hosted backup and restore rehearsal and no restore of archived objects yet; both remain to be done and recorded.

When a gas bound or RPC finality capability is unknown, stay stopped. Do not automatically assume free, failed or finalized.
