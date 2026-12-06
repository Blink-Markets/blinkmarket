# Project workflow

## Stage checkpoints

`main` takes no direct pushes: every change goes through a pull request (see
`CONTRIBUTING.md`). User preference recorded on 2026-10-03, adapted to that flow on
2026-12-06: after completing a coherent stage and running the relevant verification,
open and merge a pull request for that stage before proceeding. Do not wait for a
separate request each time, unless the user overrides this instruction.

- Review the diff and include only in-scope project changes; never include secrets,
  unrelated user edits, or generated artifacts that should remain ignored.
- Update delivery/progress documentation with the completed scope, test results,
  and any remaining verification limitations. Do not label the whole milestone
  complete when only a slice is finished.
- Commit on a task branch named `<area>/<short-topic>` with a descriptive message,
  push the branch, and open a pull request from the template with the verification
  results filled in. Do not force-push `main` or overwrite remote history. If a push
  is blocked or rejected, report it and preserve the local changes.
- Wait for the CI check `ci-ok` to be green. Record the reviewer agent's approval in
  the pull request, then squash-merge it; the pull request title becomes the commit
  subject. Delete the branch after the merge.
- When the pull request's author is the repository owner, who cannot approve their
  own pull request, the controller merges with the admin bypass only after CI is
  green and the reviewer has approved, and says so in the pull request.
- Changes to contracts, database migrations or deployment also need the code owner's
  approval (`.github/CODEOWNERS`).
- When changing web-consumed shared packages (especially domain/schemas), run
  `pnpm build` as well as `pnpm check` and the service bundle checks. Their source
  exports must reference actual `.ts` files; passing tsx/esbuild tests does not
  prove Turbopack compatibility.
- Confirm the merge commit hash and the CI result in the handoff.
- This authorization covers source-control checkpoints only; it does not authorize
  deployment, paid services, signing, or broadcasting blockchain transactions.

## Project conventions

- Internal docs (`docs/`, specs, plans, ADRs, delivery and operations docs,
  package READMEs) are written in English only. Exceptions: `README.zh-TW.md`
  and other `*.zh-TW.md` companions stay Chinese; quoted user words stay in the
  original language with an English gloss; literal zh-TW product copy (UI
  strings, fixtures) stays as is.
- Tracked files never describe a particular machine or account: no OS or
  library versions of a dev host, absolute or home paths, hand-made container
  names, local tool setups or agent-sandbox limits. Record verification limits
  as facts ("not run locally; CI ran it").
- The website and the intro video introduce the product: no project-status
  labels, no competitor comparisons, and media shown inline.
- Commit with your own identity linked to your GitHub account; never rewrite
  pushed history to fix authorship.

## Agent roles and delegation

These rules apply to any coding agent working in this repo, whatever the tool or
model. Pick models by role: a strong coding model for writing and judging code,
a cheaper fast model for read-only lookups. Name the model every time an agent
is dispatched, so that no agent silently inherits the controller's model, and
name its effort too: high for Sonnet, medium for Opus. With Claude models:

| Role | Model |
| --- | --- |
| Controller | Opus |
| Implementer | Sonnet |
| Reviewer | Sonnet; Opus for the adversarial review of a risky or security-relevant change |
| Explorer | Haiku; Sonnet for web research |

- **Controller** (the main session): reads, plans, writes briefs, integrates
  results, verifies, commits and pushes. It does not edit project code or tests
  itself; even a small, clearly specified change goes to an implementer.
- **Explorer**: read-only lookups (find code, read files and docs, survey what
  exists). Use the cheaper model, and run several in parallel when the questions
  are independent.
- **Implementer**: makes the change described in a brief. One implementer per
  task, in its own git worktree.
- **Reviewer**: reviews each implementer's diff against the brief and the plan.
  Use a different agent from the implementer; adversarial review by a second
  model is encouraged for risky or security-relevant changes.

Dispatching:

- Run one implementation task, with its review, at a time, even when tasks are
  independent. Read-only explorers may still run in parallel. A plan that lists
  tasks for parallel waves is run in order instead.
- Before dispatching, check that no agent with the same task is already running
  or finished.
- A brief states the goal, the files in scope, the constraints, the
  verification commands to run, and what to report back. Keep it short: point at
  plan, spec and finding files instead of restating them.
- Tell every agent the project conventions above, especially that internal docs
  are written in English.
- The controller owns collection: wait for every dispatched agent, read its
  report, and integrate the result before reporting. A dispatched task is not a
  finished task.
- If an agent stops midway (for example on a usage limit), let the same agent
  finish its own unfinished task instead of handing half-done work to another
  agent.
- After a review, send small or mechanical fixes to a new implementer with a
  short brief that points at the files and findings. Do not resume an agent
  whose context has grown large.
- Review at most two rounds per task. Critical, High and Medium findings are
  fixed and re-reviewed. Low findings found after the first round are recorded,
  not fixed: put them in the task's progress record, or in the brief of a later
  task they affect. If Critical or High findings remain after the second round, stop and report them to the user instead of starting a third round.

Handoff notes:

- The controller keeps its working notes as files under `.claude/handoff/` in
  the checkout. They stay local and are never committed.
- `HANDOFF.md` holds the running state of the current milestone. After each
  stage the controller appends one dated line with the commit, the user's
  decisions and the next step. A new session (after a context reset, or another
  developer) resumes by reading its last lines first.
- Each dispatched task gets a brief: `<task>-brief.md`, `<task>-review-<n>.md`,
  `<task>-fix-brief-<n>.md`. It states the goal, the files in scope, the
  constraints, the verification commands and what to report. Point agents at
  the brief instead of pasting it, so the implementer and the reviewer read the
  same rules. Rules shared by a milestone go in one common file that every
  brief points to.
- `<task>-records.md` collects figures, review findings, decisions and Lows
  while the task runs. The progress-record update is written from it.
- These notes are working material. The tracked record remains the progress
  document: move anything durable from the notes there at the stage checkpoint.

## Definition of done

A task is done only when all of these hold:

1. New behavior or a bug fix has a test that failed before the change and passes
   after it (TDD: red, green, refactor). Bug fixes address the root cause.
2. The verification for the touched area passes, run with the pinned toolchain
   (Node from `.nvmrc`, pnpm from `packageManager`). Every change runs
   `pnpm check`, except a change whose files all match the ignored paths in
   `.github/workflows/ci.yml` (the push `paths-ignore` and the `changes` job):
   it may skip `pnpm check`, since CI skips its jobs for such a change too.
   Report the skip and that reason; the review in item 3 still applies. Add the
   rows for the areas the change touches:

   | Area touched | Commands | CI job |
   | --- | --- | --- |
   | Web app, or a shared package the web consumes | `pnpm build`, `pnpm test:browsers`, `pnpm build:pages && node scripts/check-pages-export.mjs` | check, browsers |
   | API, worker or indexer, or a package they bundle | `pnpm build:services`, then `pnpm test:service-build` | check |
   | Mechanism model (`packages/mechanism-model`) or the Q13 harness (`scripts/q13/`) | `pnpm q13:invariants -- --scenarios 10000 --seed 1` (about 5 minutes) | q13-invariants |
   | Contracts, or code that talks to the chain (deployment, indexer, RFQ relay, signatures, wallets, client and example agents) | `pnpm test:contracts`, `pnpm test:anvil`, `pnpm test:contracts:seeds` | contracts |
   | Migrations, or code that runs against PostgreSQL (adapters, runtime roles and functions, jobs, alerts), and backup and restore | `pnpm test:postgres`, `pnpm drill:restore:test` | postgres |
   | Flows across the API, worker and indexer | `pnpm alpha:local` | alpha-local |
   | Reference agents, or the full market lifecycle (creation, disputes, timeouts, suggestions) | `node --import tsx --test tests/alpha/autonomous.test.ts` (about 18 minutes; needs `TEST_POSTGRES_ADMIN_URL`) | autonomous (nightly, not per push) |
   | Container images or Compose files | `pnpm test:images`, `pnpm images:smoke` | none |

   Report the real output. When a command cannot run on your host (for example
   no Docker, PostgreSQL or Playwright browsers; see `docs/DEVELOPMENT.md` for
   what each command needs), report it as not run, with the reason, and rely
   on its CI job in the pull request. The autonomous drill runs only nightly: until
   a run after the merge passes, report that row as pending. The images row has
   no CI job: run it on a host with Docker, or report the change as unverified.
3. A reviewer has approved the diff with no unresolved Critical, High or Medium
   findings, within two review rounds. Fixes for those go back to an implementer
   and are reviewed again. Low findings after the first round are recorded, not
   fixed. If Critical or High findings remain after the second round, stop and report them to the user instead of starting a third round.
4. The controller has read the final diff itself and confirmed it matches the
   brief, with no secrets, debug output or unrelated edits.
5. The stage checkpoint above is done: docs updated, pull request opened with the
   verification results, and its reviewer approval recorded.
6. CI (`ci-ok`) is green on the pull request before it merges, and the push run on
   `main` for the merge commit is green too. If either fails, fix it in a new
   commit or pull request; do not rewrite pushed history.

## Cleanup

When a task's pull request is merged, remove what it left behind: merged worktrees
and their branches, per-task logs, backup copies, review packages, and any
background wait loops or monitors started for it. Look at a target before
deleting it, and never remove anything a running agent still uses.
