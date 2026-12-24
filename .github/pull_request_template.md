## What and why

<!-- What this pull request changes, and why. One focused change per pull request.
What does "done" look like for a user or caller? -->

## Linked issue or plan

<!-- Issue, plan or spec this implements, for example docs/superpowers/plans/... -->

## Areas touched

- [ ] Contracts or the mechanism model
- [ ] Backend (API, worker, indexer, adapters, migrations)
- [ ] Web or video
- [ ] Reference agents (`examples/agents`)
- [ ] Deployment, images or Compose files
- [ ] Checks (CI, CODEOWNERS, REVIEW.md, the process docs, check scripts): its own pull request, merged by the code owner
- [ ] Docs only

## How it was run

<!-- What you started and did, following .claude/skills/verify/SKILL.md, and what you saw:
output, a response, a screenshot. Write "none" and the reason if the change was not run. -->

## Verification

<!-- The commands `pnpm verify:plan` lists for your change, with their results.
List every command that could not run here, and why; CI covers it. -->

| Command | Result |
| --- | --- |
| `pnpm check:changed` | |

Not run, and why:

## Reliability checks

<!-- Each item `pnpm review:checks` prints, with your answer and its evidence.
Write "none triggered" when it prints none. -->

## Review

<!-- Reviewer, the commit reviewed, the rounds, and each Important finding with its fix.
Fill in before the merge. -->

## Checklist

- [ ] Tests for new behaviour or a fixed bug were written first and fail without the change.
- [ ] No check was weakened to pass: no skipped test, sleep, retry or looser assertion.
- [ ] Docs are updated (internal docs in English; the `*.zh-TW.md` companion when one exists).
- [ ] The title is imperative and descriptive; it becomes the squash commit subject.
- [ ] No secrets: no keys, mnemonics, API tokens or keyed RPC URLs, in code, tests, docs or logs.
