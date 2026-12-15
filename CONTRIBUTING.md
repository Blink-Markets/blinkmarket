# Contributing to Blink Market

This page is for people and coding agents who change this repository. Checks enforce most
rules (`pnpm check`, the `ci-ok` CI check, branch protection, `.github/CODEOWNERS`); this
page covers what they cannot.

## Setup

- Node.js from [`.nvmrc`](.nvmrc) and pnpm from `packageManager` in [`package.json`](package.json) (`corepack enable` provides pnpm).
- `pnpm install --frozen-lockfile`, then `pnpm check:changed` after a change (CI runs the full `pnpm check`).
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) lists what each command needs (PostgreSQL, Docker, Playwright browsers, Foundry).

## The flow

Every change goes through a pull request.

1. Branch from an up-to-date `main` as `<area>/<short-topic>`, for example `contracts/escrow-cap` or `docs/contributing` (a further `/sub-topic` is allowed).
2. Keep each pull request small and focused on one change.
3. Run `pnpm check:changed` and `pnpm verify:plan`, run the area commands it lists, and fill in the [template](.github/pull_request_template.md) with the results. A command that cannot run on your machine is reported as not run, with the reason; its CI job covers it.
4. Merge when `ci-ok` is green and a reviewer approved. The merge is a squash, so the title becomes the commit subject: imperative, descriptive, with a scoped prefix when history uses one (`contracts:`, `docs:`, `feat(q13):`).
5. Catch up with `main` by rebasing only before the first push. Once a branch is pushed, merge `main` into it and never force-push, so pushed history is never rewritten. A stacked branch (based on another task branch) catches up the same way, bottom up: merge `main` into the lowest branch, then each branch into the one above it.

Behaviour changes and bug fixes start with a test that fails without the change. The
"Definition of done" in [AGENTS.md](AGENTS.md) applies to people as well as agents.

## Area rules

- **Contracts and the mechanism model.** A mechanism change starts with a spec in [`docs/superpowers/specs/`](docs/superpowers/specs/) or an ADR in [`docs/adr/`](docs/adr/), reviewed before the code. A pull request never deploys a contract or broadcasts a transaction; the deployment owner records deployments in [`deployments/`](deployments/) and the [deployment runbook](docs/DEPLOYMENT_RUNBOOK.md).
- **Migrations** are forward-only: add a new one instead of editing a shipped one (`pnpm check` fails on an edit).
- **Web and video** introduce the product: no project-status labels, no competitor comparisons, media shown inline.
- **Reference agents** (`examples/agents`) are independent programs; see [their README](examples/agents/README.md). A change to them or to the full market lifecycle also needs the nightly autonomous drill to pass after the merge.

## Secrets and keys

- Never commit keys, mnemonics, API tokens or keyed RPC URLs, in code, docs, logs or tests. Testnet keys are secrets too.
- Build test fixtures that look like real key formats at runtime (for example from pieces), because GitHub push protection rejects them in source.
- Keep local secrets in git-ignored `.env` files, and share a secret only through a secret manager.
- If a secret leaks, tell the maintainers at once and rotate it; deleting the commit is not enough.

## Issues

Pick a template when you open an issue: bug report, work item (a review finding, a backlog item or a sub-issue split from a larger issue) or design proposal.

- The issue body holds the current status. Update it in place (the body, or your own earlier comment) instead of adding status comments.
- Once a comment's content is folded into the body, hide the comment as outdated rather than deleting it. Keep comments the body links to, and other people's comments.
- A finished change that must wait for another pull request is opened as a draft. Its description names the blocker and what follows once it merges.

## Security issues

While the project is in development and on testnet, security findings may be filed as public issues. From the mainnet launch on, report vulnerabilities privately, through GitHub private vulnerability reporting or a direct message to a maintainer, and do not open a public issue.

## Agent-assisted contributions

Allowed. The human author is responsible for the pull request, reads the final diff and answers the review. Commits carry the author's own identity; do not rewrite pushed history to fix authorship.
