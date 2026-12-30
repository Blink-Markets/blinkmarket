# Contributing to Blink Market

One flow for everyone who changes this repository, people and coding agents alike. Checks
enforce most rules (`pnpm check`, the `ci-ok` CI check, the branch rules,
`.github/CODEOWNERS`); this page is the flow around them.

| Read | For |
| --- | --- |
| This page | The steps of a change, the area rules, secrets and issues |
| [AGENTS.md](AGENTS.md) | The definition of done, in short. Agents load it every session; it binds people too |
| [docs/VERIFICATION.md](docs/VERIFICATION.md) | What counts as evidence, which test to write, and how checks are added, protected and pruned |
| [.claude/skills/verify/SKILL.md](.claude/skills/verify/SKILL.md) | How to start each part of the system and look at a change in it |
| [REVIEW.md](REVIEW.md) | What a reviewer looks for, and the severity of a finding |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Every command and what it needs |
| [docs/AGENT_PROCESS.md](docs/AGENT_PROCESS.md) | A session that dispatches other agents |

## Setup

- Node.js from [`.nvmrc`](.nvmrc) and pnpm from `packageManager` in [`package.json`](package.json) (`corepack enable` provides pnpm).
- `pnpm install --frozen-lockfile`.
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) lists what each command needs (PostgreSQL, Docker, Playwright browsers, Foundry).

## The flow

Every change goes through a pull request, and every step leaves evidence in it.

1. **Scope.** One focused change per pull request. A mechanism change starts with a spec or an ADR (see "Area rules"). Say what "done" looks like before writing code: the behaviour a user or caller will see.
2. **Branch** from an up-to-date `main` as `<area>/<short-topic>`, for example `git switch -c contracts/escrow-cap` or `git switch -c docs/contributing` (a further `/sub-topic` is allowed).
3. **Test first.** Behaviour changes and bug fixes start with a test that fails without the change. [Which test to write](docs/VERIFICATION.md#which-test-to-write): prefer one that runs the real flow.
4. **Make the change**, fixing the root cause.
5. **Run it.** Start what you changed and use it as its user would, following the [verify skill](.claude/skills/verify/SKILL.md). Keep what you saw: output, a response, a screenshot.
6. **Cheap checks before the push.** `pnpm check:changed`, then the commands `pnpm verify:plan` lists. `pnpm review:checks` lists the reliability checks your diff triggers; answer each. A command that cannot run on your machine is reported as not run, with the reason; its CI job covers it.
7. **Open the pull request** and fill in the [template](.github/pull_request_template.md) with the real results. A finished change that must wait for another pull request is opened as a draft that names the blocker.
8. **Review.** One reviewer who is not the author reviews the final commit against [REVIEW.md](REVIEW.md). Important findings are fixed and reviewed again, at most two rounds; only an Important finding starts a round, the reviewer sets the severity, and a Nit is fixed along the way or recorded in the pull request. An approval is for one commit: a push after it needs a new look, and GitHub dismisses an approving review then. An agent's review is recorded in the pull request with the commit it read. Add the `claude-review` label for a first pass by Claude when the change touches the contracts, how money moves or is paid out, a migration, authorization or signature checks, or the deployment tooling, or when it is large and spans the backend and the contracts. It leaves one comment and is advice, not the approval; remove the label and add it again to have a later commit read.
9. **Merge** when `ci-ok` is green, the reviewer approved and the head is the commit that was reviewed. A pull request that changes a check is merged by the code owner (see "When a check fails"). The merge is a squash, so the title becomes the commit subject: imperative, descriptive, with a scoped prefix when history uses one (`contracts:`, `docs:`, `feat(q13):`).
10. **After the merge**, confirm the push run on `main` is green, and fix forward in a new pull request if it is not. It is the complete run: a pull request runs only [what its change needs](docs/VERIFICATION.md#what-ci-runs). When a bug got past these steps, [turn the miss into a rule](docs/VERIFICATION.md#a-miss-becomes-a-rule).

Catch up with `main` by rebasing only before the first push. Once a branch is pushed, merge `main` into it and never force-push, so pushed history is never rewritten. A stacked branch (based on another task branch) catches up the same way, bottom up: merge `main` into the lowest branch, then each branch into the one above it.

## When a check fails

- Fix the cause; never weaken the check (no skipped or deleted test, sleep, retry or looser assertion).
- If the same check still fails after three attempts, stop and bring in a person, with what you tried.
- A change to a check itself (the "Checks" paths in [CODEOWNERS](.github/CODEOWNERS)) goes in its own pull request, except the edits [docs/VERIFICATION.md](docs/VERIFICATION.md#a-change-cannot-change-its-own-judge) lists as riding with their cause. The code owner merges that pull request. An agent gets it reviewed and `ci-ok` green and then hands it over; when the owner is also the author, GitHub cannot take their approval, so they merge with the admin bypass after the recorded review.

The reasons, and the rules for flaky tests and new gates, are in [docs/VERIFICATION.md](docs/VERIFICATION.md).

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

- Every issue has three kinds of label: what it is (`bug` or `enhancement`), one `priority:` (`high` blocks a launch or other work, or puts funds or a live service at risk; `medium` is planned work that nothing waits on yet; `low` is not urgent or deferred) and at least one `area:`. The templates ask for them and set them. An issue opened without a template, with `gh issue create` or the API, passes them itself (GitHub takes them only from someone who can label issues): `--label enhancement --label "priority: medium" --label "area: backend"`. A maintainer may change the priority: change the label, not the answer in the body.
- The issue body holds the current status. Update it in place (the body, or your own earlier comment) instead of adding status comments.
- Once a comment's content is folded into the body, hide the comment as outdated rather than deleting it. Keep comments the body links to, and other people's comments.

## Security issues

While the project is in development and on testnet, security findings may be filed as public issues. From the mainnet launch on, report vulnerabilities privately, through GitHub private vulnerability reporting or a direct message to a maintainer, and do not open a public issue.

## Agent-assisted contributions

Allowed, and held to the same flow. The human author is responsible for the pull request, reads the final diff and answers the review. Commits carry the author's own identity; do not rewrite pushed history to fix authorship.
