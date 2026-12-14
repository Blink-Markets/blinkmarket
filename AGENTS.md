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
  either check fails, fix it forward in a new pull request.
- This covers source control only. It never authorizes deployment, paid services,
  signing, or broadcasting blockchain transactions.

## Conventions no check catches

- Internal docs are English; quoted user words keep their language with an English gloss,
  and `*.zh-TW.md` companions stay Chinese.
- Tracked files never describe a machine or account: no host OS or tool versions,
  container names, local setups or agent-sandbox limits. Record a limit as a fact
  ("not run locally; CI ran it").
- The website and the intro video introduce the product: no project-status labels, no
  competitor comparisons, media shown inline.
- Commit with your own GitHub-linked identity; never rewrite pushed history.

## Definition of done

1. New behavior or a bug fix has a test that failed before the change and passes after it
   (red, green, refactor). Fix the root cause.
2. Run `pnpm check:changed` (typechecks, tests and gates for the changed scope) and the
   area commands that `pnpm verify:plan` lists besides `pnpm check`, with the pinned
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

<!-- process -->

## Agent roles and delegation

Pick models by role and name the model and effort for every dispatched agent (high for
Sonnet, medium for Opus), so no agent silently inherits the controller's model.

| Role | Model | Does |
| --- | --- | --- |
| Controller | Opus | The main session: reads, plans, writes briefs, integrates, verifies, commits, pushes. It does not edit project code or tests, even for a small change. |
| Implementer | Sonnet | Makes the change in a brief, in its own git worktree. One per task. |
| Reviewer | Sonnet; Opus for an adversarial review of a risky or security-relevant change | Reviews the implementer's diff against the brief and the plan. Never the implementer itself. |
| Explorer | Haiku; Sonnet for web research | Read-only lookups; several may run in parallel. |

- Run one implementation task, with its review, at a time; a plan's parallel waves run in
  order. Before dispatching, check that no agent already ran or runs the same task.
- A brief states the goal, files in scope, constraints, verification commands and what to
  report, and points at plan, spec and finding files instead of restating them. Tell every
  agent the conventions above.
- The controller waits for every dispatched agent and integrates its report before
  reporting. An agent that stopped midway (for example on a usage limit) finishes its own
  task. Send review fixes to a new implementer with a short brief; do not resume an agent
  whose context has grown large.
- At most two review rounds per task. Critical, High and Medium findings are fixed and
  re-reviewed. Lows found after the first round are recorded in the progress record or the
  brief of a later task they affect. If Critical or High findings remain after the second
  round, stop and report them to the user.

## Handoff notes

Working notes live in `.claude/handoff/` (git-ignored) and are never committed.

- `HANDOFF.md` is the running state of the milestone: after each stage append one dated
  line with the commit, the user's decisions and the next step. A new session reads its
  last lines first.
- Per task: `<task>-brief.md`, `<task>-review-<n>.md`, `<task>-fix-brief-<n>.md`, and
  `<task>-records.md` for figures, findings, decisions and Lows. Rules shared by a
  milestone go in one common file that every brief points to. Agents are pointed at the
  brief, not given a pasted copy.
- Move anything durable from the notes into the progress document at the stage checkpoint.

## Cleanup

After a merge, remove what the task left behind: merged worktrees and their branches,
per-task logs, backup copies, review packages, and background wait loops or monitors.
Look at a target before deleting it, and never remove anything a running agent still uses.
