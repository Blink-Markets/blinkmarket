# Project workflow

People and agents follow one flow: [CONTRIBUTING.md](CONTRIBUTING.md). Read it before the first
change of a session. Checks enforce most rules: `pnpm check`, CI (`ci-ok`, branch names), the
branch rules and `.github/CODEOWNERS`. This file holds what they cannot check.

## Definition of done

1. New behavior or a bug fix has a test that failed before the change and passes after it. Fix
   the root cause.
2. You ran the change, not only its tests, as `.claude/skills/verify/SKILL.md` says for its
   area, and kept what you saw.
3. You ran `pnpm check:changed` and the commands `pnpm verify:plan` lists, with the pinned
   toolchain, and answered the items `pnpm review:checks` prints. Report real output. A command
   your host cannot run is "not run", with the reason; its CI job covers it. The nightly
   autonomous drill stays "pending" until a run after the merge passes.
4. A reviewer who is not the author approved the final commit with no open Important finding
   ([REVIEW.md](REVIEW.md)).
5. You read the final diff yourself: it matches the task, with no secrets, debug output or
   unrelated edits.
6. The stage checkpoint below is done and `ci-ok` is green.

## Checks stay honest

- Never make a check pass by weakening it: no skipped or deleted test, sleep, retry or looser
  assertion (a flaky test: see VERIFICATION.md). If the same check still fails after three
  attempts at the cause, stop and ask a person.
- A change to a check (the "Checks" paths in CODEOWNERS) goes in its own pull request, except the
  edits VERIFICATION.md lists as riding with their cause. An agent gets it reviewed and `ci-ok`
  green, then hands it to the code owner, who merges it.
- A miss becomes a rule, and rules are pruned: [docs/VERIFICATION.md](docs/VERIFICATION.md).

## Stage checkpoints

After a coherent stage passes its verification, open and merge its pull request before going on,
without waiting to be asked, unless the user says otherwise (user preference since 2026-10-03).
A pull request that changes a check is opened the same way and left for the owner to merge.

- Include only in-scope changes: no secrets, unrelated user edits or generated files. Update the delivery or progress doc with the scope, the results
  and the limits; a slice is not a milestone. When no delivery or progress doc covers the
  changed area, the pull request (and its issue, if any) records the scope, the results and the
  limits instead.
- Fill in the pull request template with the real results. If a push is rejected, report it and
  keep the local changes.
- Record the reviewer's approval and the reviewed commit in the pull request. Squash-merge only
  when the head is that commit. When the author is the repository owner, use the admin bypass
  only after `ci-ok` is green and the reviewer approved, and say so.
- In the handoff, confirm the merge commit and that the push run on `main` is green; if not, fix
  it forward. A merge of only `paths-ignore` paths starts no push run: the pull request's `ci-ok`
  is then the evidence.
- If the merge deployed the site, check the `walk` job of its Pages run too:
  [After a deploy](docs/VERIFICATION.md#after-a-deploy).
- This never authorizes deployment, paid services, signing or broadcasting transactions.

## Conventions no check catches

- Tracked files never describe a machine or account: no host OS, tool versions, local setups or
  sandbox limits. Record a limit as a fact ("not run locally; CI ran it").
- Code, comments, commit messages, pull requests and internal docs are English. Quoted user
  words keep their language, with an English gloss. `*.zh-TW.md` companions and
  product copy stay Chinese.
- The website and the video introduce the product: no project-status labels, no competitor
  comparisons, media shown inline.
- Commit with your own GitHub-linked identity; never rewrite pushed history.

A session that dispatches other agents also follows [docs/AGENT_PROCESS.md](docs/AGENT_PROCESS.md).
