# Project workflow

Checks enforce most rules: `pnpm check` (types, tests, package boundaries, internal-doc
language, home paths, the migration lock), CI (`ci-ok`, branch names), branch protection
and `.github/CODEOWNERS`. This file holds only what they cannot check.

## Stage checkpoints

After a coherent stage passes its verification, open and merge its pull request before
going on, without waiting to be asked, unless the user says otherwise (user preference
since 2026-10-03; every change goes through a pull request).

- Include only in-scope changes: no secrets, unrelated user edits or generated files.
- Update the delivery or progress doc with the scope, test results and verification
  limits. Do not call a milestone complete when only a slice is done.
- Fill in the pull request template with the real verification results. If a push is
  rejected, report it and keep the local changes.
- Record the reviewer's approval in the pull request, then squash-merge. When the author
  is the repository owner, merge with the admin bypass only after `ci-ok` is green and the
  reviewer approved, and say so in the pull request.
- In the handoff, confirm the merge commit and that the push run on `main` is green; if
  either check fails, fix it forward in a new pull request. A merge that changes only paths
  on the push `paths-ignore` list of `ci.yml` starts no push run: the pull request's `ci-ok`
  is then the evidence.
- This covers source control only. It never authorizes deployment, paid services,
  signing, or broadcasting blockchain transactions.

## Conventions no check catches

- Code, comments, commit messages, pull requests and internal docs are English; quoted
  user words keep their language with an English gloss. `*.zh-TW.md` companions and
  product copy stay Chinese where they are.
- Tracked files never describe a machine or account: no host OS or tool versions,
  container names, local setups or agent-sandbox limits. Record a limit as a fact
  ("not run locally; CI ran it").
- The website and the intro video introduce the product: no project-status labels, no
  competitor comparisons, media shown inline.
- Commit with your own GitHub-linked identity; never rewrite pushed history (catch up with
  `main` by merging it into a pushed branch).

## Definition of done

1. New behavior or a bug fix has a test that failed before the change and passes after it
   (red, green, refactor). Fix the root cause.
2. Run `pnpm check:changed` (typechecks, tests and gates for the changed scope) and the
   other commands `pnpm verify:plan` lists, with the pinned
   toolchain (`.nvmrc`, `packageManager`), and report the real output. CI runs the full
   `pnpm check` on every pull request; run it locally only on request or when
   `pnpm check:changed` falls back to it. A command your host cannot run (see
   `docs/DEVELOPMENT.md` for what each needs) is reported as not run, with the reason, and
   its CI job covers it. The nightly autonomous drill stays
   "pending" until a run after the merge passes.
3. A reviewer approved the diff with no open Critical, High or Medium finding.
4. You read the final diff yourself: it matches the task, with no secrets, debug output or
   unrelated edits.
5. The stage checkpoint above is done and `ci-ok` is green.

A session that dispatches other agents (controller, implementers, reviewers) also follows
[`docs/AGENT_PROCESS.md`](docs/AGENT_PROCESS.md).
