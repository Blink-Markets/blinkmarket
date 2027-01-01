# AWS deployment plan (option A: one EC2 host + Docker Compose)

Status: step 1 (AWS access) done on 2026-11-23. Drafted 2026-11-23 for a test deployment paid from AWS
credits. Generation `p2-alpha-1` is on Base Sepolia, and its public API is served at
https://api.blinkmarket.xyz following this topology. Environment-specific AWS identifiers, IP addresses,
bucket names and credentials stay outside this repository. Creating AWS resources, paid services,
signing and broadcasting all need explicit approval from the user first (see `AGENTS.md`); this plan
does not grant it.

## Decision

Run the API, worker and indexer as three containers on one EC2 host, with RDS for PostgreSQL 17 as
the database and the domain kept on Cloudflare. This matches the "single application host plus one
managed PostgreSQL" target in [Operations](OPERATIONS.md) and reuses `infra/compose.alpha.yaml` and
`infra/Dockerfile.{api,worker,indexer}`.

- AWS App Runner is not an option: it stopped accepting new customers on 2026-04-30
  ([notice](https://docs.aws.amazon.com/apprunner/latest/dg/apprunner-availability-change.html)).
- Later, for several hosts, move the same images to ECS Fargate
  ([ECS Express Mode](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/express-service-getting-started.html)
  can front the API).

Topology:

```text
Agent ──HTTPS──> Cloudflare (proxied, Full strict) ──443──> EC2: Caddy ──> API :3001 ──> content dir (EBS)
                                                            EC2: Worker :3002, Indexer :3003 (internal only)
API / Worker / Indexer ──SQL, one login each──> RDS PostgreSQL 17 (private subnet)
API / Worker / Indexer ──RPC──> Base Sepolia (84532)      Agent ──signs its own txs──> Base Sepolia
```

## Inputs to collect

| Item | Used for | Source |
| --- | --- | --- |
| AWS CLI profile `blink` (IAM user `blink-deployer`, see step 1) | AWS CLI | user, per host |
| AWS region: `ap-northeast-1` (decided 2026-11-23) | all resources | decided |
| Credit amount and expiry | instance sizes, budget alerts | user |
| API subdomain on Cloudflare, e.g. `api.<domain>` | `WALLET_BINDING_ORIGIN`, `SPEC_PUBLIC_ORIGIN` (HTTPS required) | user |
| Cloudflare access (dashboard, or an API token scoped to the zone) | DNS record, Origin CA certificate | user |
| Base Sepolia RPC URLs, primary and backup | deploy, API signature checks, indexer, worker alerts | user |
| Dedicated deployer wallet with Base Sepolia ETH and, for a new vault, 101 of Circle's testnet USDC | `pnpm contracts:deploy --broadcast` only | user |
| Treasury address (a multisig such as a Safe, not the deployer) | `--treasury` of the contract deploy | user |
| Alert webhook (optional) | worker `alert.deliver` | user |
| `BLINK_DEPLOYMENT_ID` | all three services | produced by deploy + register |
| Per-service DB logins | API, worker, indexer, deployment registration | produced in step 3 |

## Steps

1. **AWS access (done 2026-11-23).** Every AWS CLI command in this plan uses `--profile blink`.
   What exists in the account, created in the console by an administrator:

   | Resource | Setting |
   | --- | --- |
   | Budget `blink-test` | Monthly cost budget from the template; email alerts at 85% actual, 100% actual and 100% forecast |
   | IAM role `blink-ec2-ssm` | Trusted entity: EC2. Policy: `AmazonSSMManagedInstanceCore`. Tag `project=blinkmarket`. The console also made an instance profile with the same name, used in step 4 |
   | IAM group `blink-deployers` | AWS managed policies `AmazonEC2FullAccess`, `AmazonRDSFullAccess`, `SecretsManagerReadWrite`, `AmazonSSMFullAccess`, `CloudWatchLogsFullAccess`; inline policy `blink-pass-ec2-role` (below) |
   | IAM user `blink-deployer` | Member of `blink-deployers`; no console access; one access key for the CLI; tag `project=blinkmarket` |

   Inline policy `blink-pass-ec2-role` (`<account-id>` is the 12-digit account ID):

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Action": "iam:PassRole",
       "Resource": "arn:aws:iam::<account-id>:role/blink-ec2-ssm",
       "Condition": { "StringEquals": { "iam:PassedToService": "ec2.amazonaws.com" } }
     }]
   }
   ```

   The user has no other IAM rights, so `iam:GetRole` and similar reads are denied by design; new
   roles or policies need an administrator. Add `AmazonEC2ContainerRegistryPowerUser` to the group
   only when ECR is used.

   Setting up a new host or device: install AWS CLI v2 (official installer; a user-local install is
   fine), then the person who owns the key runs `aws configure --profile blink` in a terminal on that
   host (region `ap-northeast-1`, output `json`). The key goes only into the AWS shared credentials
   file of that host: never into chat, command arguments, shell history, the repo or logs. Secret
   proxies that substitute a placeholder in HTTP headers do not work here, because the CLI signs
   requests with the secret key (SigV4) instead of sending it. A lost or exposed key is deactivated
   in the console and replaced with a new one. Check the host with
   `aws sts get-caller-identity --profile blink`; the ARN must end in `user/blink-deployer`. For
   `aws ssm start-session` (step 4) the host also needs the Session Manager plugin.
2. **Contracts on Base Sepolia** (not AWS; first broadcast of this tooling to a public network).
   Dry run without a key:
   `DEPLOY_RPC_URL=<rpc> pnpm contracts:deploy -- --params base-sepolia --treasury <addr> --deployment-id <id> --asset <usdc> --deployer <addr> --out deployments/base-sepolia/<id>.manifest.json`.
   `<usdc>` is Circle's USDC on Base Sepolia (`CIRCLE_BASE_SEPOLIA_USDC` in
   `packages/adapters/src/protocol-deployer.ts`), and the dry run already needs the deployer to hold the
   101 of it that a new vault takes. To reuse a vault, pass `--shared-from <manifest>` instead.
   The user then adds `--broadcast` with `DEPLOYER_PRIVATE_KEY`. Check with `pnpm manifest:validate`
   and `pnpm manifest:verify`, then commit the manifest. The key never goes into a service env.

   Deployer and treasury are separate for every new generation. `pnpm contracts:deploy` refuses a shared
   deployer and treasury unless `--allow-shared-treasury` is passed. The deployer is a dedicated
   EOA: it holds only the gas and the asset the deployment needs, is used only for the broadcast from
   an operator machine, and is never mounted on any service host (including the EC2 host). The treasury is a
   multisig (for example a Safe). `p2-alpha-1` shares one EOA for both, and its treasury is immutable
   in `BlinkRegistry` and `BlinkJurors`, so the separation starts with the next generation (see
   [Operations](OPERATIONS.md)).
3. **RDS and DB logins.** `aws rds create-db-instance` with engine postgres 17, `db.t4g.micro`, 20 GB
   gp3, `--manage-master-user-password`, `--no-publicly-accessible`, 7-day backups, security group
   open only to the EC2 security group on 5432. From the EC2 host:
   `DATABASE_URL=<owner url> pnpm db:migrate`, then one login per service, as in
   `scripts/images-smoke.ts`:
   `CREATE ROLE <name> LOGIN PASSWORD '<random>' IN ROLE blink_api` (and `blink_worker`,
   `blink_indexer`, `blink_deployment_admin`). Register the deployment:
   `DEPLOYMENT_ADMIN_DATABASE_URL=<deploy login> BASE_SEPOLIA_RPC_URL=<rpc> pnpm deployment:register <manifest> <deployment-id>`.
4. **EC2 host.** `t3.medium` (x86, same as CI), Amazon Linux 2023, 30 GB gp3, instance profile
   `blink-ec2-ssm` from step 1, no port 22 (use `aws ssm start-session`). Security group: 443 from
   Cloudflare IP ranges only. Install Docker with the Compose plugin, git, Node 22 and pnpm; clone the
   repo; `pnpm images:build`. Create a persistent content directory (for example `/srv/blink/specs`)
   owned by the container's `node` user: the S3 adapter is not implemented, so the API reads and writes
   market specs on this local host storage, protected by daily EBS snapshots (see Verification,
   monitoring, backup). ECR is not needed until there is more than one host.
5. **Services.** A new compose file based on `infra/compose.alpha.yaml` without postgres and anvil,
   plus Caddy. Secrets in mode-600 env files on the host or from Secrets Manager, never in the repo.

   | Service | Required environment | Exposed |
   | --- | --- | --- |
   | API | `BLINK_API_MODE=markets`, `API_DATABASE_URL`, `BASE_SEPOLIA_RPC_URL`, `BLINK_DEPLOYMENT_ID`, `WALLET_BINDING_ORIGIN=https://api.<domain>`, `SPEC_PUBLIC_ORIGIN=https://api.<domain>`, `SPEC_OBJECT_DIRECTORY=/data/specs`, `API_TRUSTED_PROXIES` | through Caddy only |
   | Worker | `WORKER_ENABLED=true`, `WORKER_DATABASE_URL`, `BLINK_DEPLOYMENT_ID`, `BASE_SEPOLIA_RPC_URL`; optional `ALERT_SINK=webhook`, `ALERT_WEBHOOK_URL` | no |
   | Indexer | `CHAIN_INDEXER_ENABLED=true`, `INDEXER_TX_TRACKING_ENABLED=true`, `INDEXER_DATABASE_URL`, `INDEXER_DEPLOYMENT_ID`, `BASE_SEPOLIA_RPC_URL` | no |

   Run `pnpm deploy:preflight <env-file>` on each env file. Start the indexer first and wait for
   `/health/chain-index` to be fresh (a stale index makes identity-acting API writes return
   `503 INDEX_STALE`), then the worker and API. Run exactly one indexer per deployment (lease owner).
   Use `restart: unless-stopped`.

   The EC2 host and the three containers hold no market-role keys and no deployer key: the platform runs
   no market role. Early-testnet test jurors, if any, are operator-run test agents with their own keys
   kept off the platform host (see [Operations](OPERATIONS.md)).

   `API_TRUSTED_PROXIES`: the path is client → Cloudflare → Caddy → API, so list Caddy's Docker subnet
   plus Cloudflare's published IP ranges (wildcards and whole-internet ranges are rejected). The API takes
   the client IP only from the `X-Forwarded-For` chain through these trusted proxies; it does not read
   `CF-Connecting-IP`. Configure Caddy to trust Cloudflare's ranges, so that it passes on the
   `X-Forwarded-For` that Cloudflare sets instead of replacing it. Verify after launch that rate limits
   key on the real client IP.
6. **Cloudflare DNS and HTTPS.** Elastic IP on the instance; Cloudflare `A` record `api` → Elastic IP,
   proxied. Use SSL/TLS mode Full (strict), with a Cloudflare Origin CA certificate on Caddy. Set the
   mode zone-wide, or only for the API hostname with a Configuration Rule; the rule is the better choice
   when the root site has no valid origin certificate. Caddy listens on 443 and proxies to `api:3001`;
   3002 and 3003 stay on the Docker network. The security group admits 443 from Cloudflare IP ranges
   only. No ALB or ACM.

   Cache only `/v1/content/*`, with a Cache Rule that is eligible for cache and sets Edge TTL to "Use
   cache-control header if present". Do not use a rule that ignores the origin `Cache-Control`. The API
   sends `Cache-Control: public, max-age=31536000, immutable` on a `200` for stored content and
   `Cache-Control: no-store` on every `4xx` response from `/v1/content/*` (an unknown hash is `404`, a
   malformed one `400`). A rule that ignored the header could keep a `404` or an error at the edge.
   A checked request on `p2-alpha-1` showed the `200` as `cf-cache-status: HIT` and the `404` as
   `BYPASS`. Add no cache rule for any other `/v1/*` route, so that none is eligible for edge caching.
   `/v1/health`, `/v1/markets` and `/v1/deployment` send `Cache-Control: no-store` and showed
   `cf-cache-status: DYNAMIC`. A few read routes send their own `no-cache` or short `max-age` for
   clients; with no rule, Cloudflare still does not cache them. The two freshness routes
   (`/v1/markets/:id/freshness` and `/v1/markets/freshness`) also get no cache rule: they send
   `Cache-Control: public, max-age=60` and the API caches each market for 30 seconds itself, the
   per-IP read limit is enforced at the origin, and an edge cache that ignores `Vary: Origin` can
   hand the website an answer without its CORS header. Check `cf-cache-status: DYNAMIC` on them
   (see the checklist in [Operations](OPERATIONS.md#cors-caching-and-the-freshness-routes)). The API
   sets the CORS headers itself (`API_CORS_ORIGINS`), so Caddy must add none: two sets of
   `Access-Control-*` headers make a browser refuse the response.

## Verification, monitoring, backup

- `https://api.<domain>/v1/health` returns 200 and `/v1/deployment` shows the registered deployment.
- Indexer `/health/chain-index` is fresh; worker `/health/jobs` shows no DEAD jobs.
- A reference agent from `examples/agents` (`BLINK_API_URL` = new API, `BLINK_RPC_URL` = Base Sepolia)
  runs a creator and a trader through registration, upload, creation and one RFQ.
- Worker alerts (RPC failure, index lag, DEAD jobs, undistributed fees) reach the webhook.
- Container logs via the Docker `awslogs` driver to CloudWatch Logs, 14-day retention. RDS automated
  backups 7 days; daily EBS snapshots of the content volume (Data Lifecycle Manager). Rehearse one
  restore from an RDS snapshot, then `pnpm chain:rebuild`.
- Out of band, keep a copy of the canonical deployment manifest in private, versioned object storage
  such as S3. Keep there too any offline, encrypted backup of an operator key, which is used only for
  the broadcast from an operator machine, never mounted on any service host (including the EC2 host).
  This is an operator backup only: no runtime container reads from S3, and the API still serves specs
  from the local content directory.

## Known risks (not yet tested)

- Migrations have only run on the official PostgreSQL image. The RDS master user is not a true
  superuser; a migration that needs one would fail in step 3. No migration was found that creates an
  extension or uses `ALTER SYSTEM`.
- RDS for PostgreSQL 15+ forces TLS by default. Connection strings need `sslmode` and the RDS CA bundle;
  confirm node-postgres behaviour on the first connection.
- The contract deploy tooling has only been verified on a local Anvil.

## Cost and cleanup

Ongoing charges: EC2, RDS, EBS, Elastic IP (public IPv4) and CloudWatch Logs. Estimate with the AWS
Pricing Calculator for the chosen region; no prices are recorded here. Tag everything
`project=blinkmarket`. Stopping EC2 and RDS pauses compute charges (RDS restarts itself after 7 days);
disks and the Elastic IP still bill. Teardown order: Cloudflare DNS record → EC2 and Elastic IP → RDS
(keep a final snapshot) → EBS snapshots → CloudWatch log groups.

## Open decisions

- [x] AWS region: `ap-northeast-1`
- [ ] API subdomain name
- [ ] RPC provider (primary and backup)
- [ ] Treasury address and deployment ID
- [ ] Whether the Web docs site moves to AWS (S3 + CloudFront) or stays as is
- [ ] HTTPS through Cloudflare proxy + Origin CA (assumed above) or an AWS ALB + ACM
