# Agent process

How a session that dispatches other agents works: roles, briefs, review rounds, handoff notes
and cleanup. The shared rules (stage checkpoints, conventions, definition of done) are in
[AGENTS.md](../AGENTS.md); every dispatched agent follows them.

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
  agent the conventions in AGENTS.md, and to run the change as
  `.claude/skills/verify/SKILL.md` says and report what it saw.
- The controller waits for every dispatched agent and integrates its report before
  reporting. An agent that stopped midway (for example on a usage limit) finishes its own
  task. Send review fixes to a new implementer with a short brief; do not resume an agent
  whose context has grown large.
- One reviewer per task, at most two rounds; a second reviewer on top is not the way to find
  more. Severity is the one in [REVIEW.md](../REVIEW.md): Important findings are fixed and
  re-reviewed; Pre-existing findings become issues. The second round gets the first round's
  findings and the fixes, and builds on them. If an Important finding remains after the second
  round, stop and report it to the user.
- Only an Important finding starts another round. A Nit is fixed in the same push as the
  Important fixes, or recorded in the pull request or the brief of a later task it affects. A
  push that fixes only Nits after an approval gets one look at the new commits from the same
  reviewer, which is not a round; if that look finds an Important problem, it counts as one.
- The implementer marks the pull request ready for review as soon as its own checks pass, so
  the automated review runs while the reviewer reads. The reviewer judges each automated
  comment in its round: valid and Important, valid and Nit, or not valid with the reason. The
  controller merges only after the automated review of the final commit has finished or
  reported that it will not run.
- An implementer stays in its brief. A fault it finds outside the brief is reported with how to
  reproduce it, not fixed; the controller decides whether it becomes an issue or joins the task.
- A report shows that each new test failed without the change: its output on the code before
  the fix, or the planted fault that turns it red. The reviewer sends back a fix whose test has
  neither.
- Planted faults are kept as a list in the task's records and in the pull request: what was
  changed, which tests went red, and at which commit. Each later round reruns the whole list on
  the new commit. A fault that was red and is now green is a weakened check: it is fixed before
  the merge, whatever the verdict.
- Agents share one machine. An agent stops only processes it started, by process id, and
  removes only paths, databases and roles it created, by exact name; never by a pattern. It
  reports what it left behind and why. A command that cannot run because another agent holds a
  fixed port is "not run", with the reason.
- An implementer whose check still fails after three attempts at the cause stops and reports;
  the controller then brings in the user rather than dispatching a fourth attempt.

## Handoff notes

Working notes live in `.claude/handoff/` (git-ignored) and are never committed.

- `HANDOFF.md` is the running state of the milestone: after each stage append one dated
  line with the commit, the user's decisions and the next step. A new session reads its
  last lines first.
- Per task: `<task>-brief.md`, `<task>-review-<n>.md`, `<task>-fix-brief-<n>.md`, and
  `<task>-records.md` for figures, findings, decisions, Nits and the planted faults. Rules
  shared by a milestone go in one common file that every brief points to. Agents are pointed
  at the brief, not given a pasted copy.
- Move anything durable from the notes into the progress document at the stage checkpoint.

## Cleanup

After a merge, remove what the task left behind: merged worktrees and their branches,
per-task logs, backup copies, review packages, and background wait loops or monitors.
Look at a target before deleting it, and never remove anything a running agent still uses.
