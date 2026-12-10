# Contributing to Blink Market

This page is for people and coding agents who change this repository. It links to the detailed rules instead of copying them.

## Languages

- Code, comments, commit messages, pull requests and internal docs (`docs/`, specs, plans, ADRs, package READMEs) are written in English.
- `README.zh-TW.md` and the other `*.zh-TW.md` companions stay in Traditional Chinese; technical terms and identifiers stay in English.
- Literal zh-TW product copy (UI strings, fixtures) stays as it is.
- Tracked files never describe a particular machine or account: no host paths, OS or tool versions of a dev host, or account emails. Record a verification limit as a fact ("not run locally; CI ran it").

## Setup

- Node.js from [`.nvmrc`](.nvmrc) and pnpm from `packageManager` in [`package.json`](package.json) (`corepack enable` provides pnpm).
- `pnpm install --frozen-lockfile`, then `pnpm check`.
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) lists what each command needs (PostgreSQL, Docker, Playwright browsers, Foundry).

## The flow

Nothing is pushed to `main` directly. Every change, from a person or an agent session, goes through a pull request.

1. Branch from an up-to-date `main`. Name the branch `<area>/<short-topic>`, for example `contracts/escrow-cap`, `api/rate-limit`, `web/market-page`, `docs/contributing`.
2. Keep each pull request small and focused on one change.
3. Open the pull request with the [template](.github/pull_request_template.md) filled in: what and why, the linked issue or plan, the areas touched, and the verification commands with their results.
4. Merge when the `ci-ok` check is green and one reviewer has approved. The merge is a **squash**, and the pull request title becomes the commit subject: imperative, descriptive, with a scoped prefix when history uses one (`contracts:`, `docs:`, `feat(q13):`).
5. Rebase on `main` to catch up; do not merge `main` into your branch. Force-pushing your own branch is fine; never force-push `main`.
   Stacked pull requests are the exception. When a branch is based on another task branch, catch up by merging, bottom up: merge `main` into the lowest branch, then each branch into the one above it. Rebasing a stack would rewrite every branch above it. The squash merge keeps these merge commits out of `main`.
6. Delete the branch after the merge.

CI runs on every pull request, including documentation-only ones. A pull request that touches only planning notes, `AGENTS.md`, this file or the ownership files skips the heavy jobs, and `ci-ok` still reports. The gate is explained at the top of [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

## Definition of done

The "Definition of done" section of [AGENTS.md](AGENTS.md), with its table of commands per area, applies to people as well as agents.

- Behaviour changes and bug fixes start with a test that fails without the change (red, green, refactor).
- Run `pnpm check` and the rows of the table for every area you touched, with the pinned toolchain.
- Report the real output. A command that cannot run on your machine is reported as not run, with the reason; its CI job covers it.

## Review

- One approval is required. Changes under the paths in [`.github/CODEOWNERS`](.github/CODEOWNERS) (contracts and the mechanism model, database migrations, deployment) also need the owner's approval.
- The reviewer checks the diff against the issue or plan, the tests, secrets and the docs.
- The author resolves or answers every comment.

## Area rules

**Contracts** (`contracts/`, `packages/mechanism-model/`)
- A mechanism change starts with a spec in [`docs/superpowers/specs/`](docs/superpowers/specs/) or an ADR in [`docs/adr/`](docs/adr/), reviewed before the code.
- Run the contracts row of the table: Foundry tests (`pnpm test:contracts`, `pnpm test:contracts:seeds`) and the Anvil suites. The mechanism model also has `pnpm q13:invariants`.
- A pull request never deploys a contract or broadcasts a transaction. Deployments are recorded in [`deployments/`](deployments/) and the [deployment runbook](docs/DEPLOYMENT_RUNBOOK.md) by the deployment owner.

**Backend** (API, worker, indexer, adapters)
- Run `pnpm build:services` and `pnpm test:service-build`.
- Migrations in `packages/adapters/migrations/` are forward-only: never edit one that has shipped, add a new one. The migration owner reviews them. Run the PostgreSQL row (`pnpm test:postgres`, `pnpm drill:restore:test`).

**Web and video** (`apps/web`, `video/`)
- Run the web row (`pnpm build`, `pnpm test:browsers`, `pnpm build:pages && node scripts/check-pages-export.mjs`).
- The website and the introduction video introduce the product: no project-status labels, no competitor comparisons, media shown inline.

**Agents** (`examples/agents`)
- The reference agents are independent programs; see [their README](examples/agents/README.md). A change to them or to the full market lifecycle also needs the nightly autonomous drill to pass after the merge.

## Secrets and keys

- Never commit keys, mnemonics, API tokens or keyed RPC URLs, in code, docs, logs or tests. Testnet keys are secrets too.
- Build test fixtures that look like real key formats at runtime (for example from pieces), because GitHub push protection rejects them in source.
- Keep local secrets in `.env` files, which are git-ignored.
- Share a secret only through a secret manager, never in an issue, a pull request or a chat.
- If a secret leaks, tell the maintainers at once and rotate it; deleting the commit is not enough.

## Security issues

Report a vulnerability privately to the maintainers, through GitHub private vulnerability reporting or a direct message to a maintainer. Do not open a public issue.

## Agent-assisted contributions

Allowed. The human author is responsible for the pull request, reads the final diff and answers the review. [AGENTS.md](AGENTS.md) describes the agent workflow. Commits carry the author's own identity; do not rewrite pushed history to fix authorship.
