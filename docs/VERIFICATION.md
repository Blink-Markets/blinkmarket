# Verification

How a change is shown to work, for people and coding agents alike. The steps of a change are in
[CONTRIBUTING.md](../CONTRIBUTING.md); the commands and what each needs are in
[Development](DEVELOPMENT.md); how each part of the system is started and looked at is in the
[verify skill](../.claude/skills/verify/SKILL.md). This page holds the rules behind them.

The aim: nobody has to read every line of every diff. The author defines what "done" looks like
and brings evidence; the reviewer reads the evidence and the risky parts. That works only while
the checks are trustworthy, so most of this page is about keeping them so.

## Evidence, in the order it is gathered

| Step | What | Where |
| --- | --- | --- |
| 1 | A test that fails without the change | The change itself |
| 2 | The change run in the real system, and what was seen | The [verify skill](../.claude/skills/verify/SKILL.md) |
| 3 | The cheap checks, before the push | `pnpm check:changed`, then the commands `pnpm verify:plan` lists |
| 4 | The reliability checks the diff triggers, each answered | `pnpm review:checks` |
| 5 | The checks the change needs | CI: `ci-ok` on the pull request ([what it runs](#what-ci-runs)) |
| 6 | One review of the final commit | [REVIEW.md](../REVIEW.md) |
| 7 | After the merge | The complete run: the push run on `main`; the walk of the deployed site; the nightly autonomous drill |

Steps 1 to 4 come before the pull request: a bug the author could have caught must not spend
review and CI time. The pull request records each step with its real result. A step that was not
done is written as "not run" or "none", with the reason; an empty field is not allowed, so that
unverified changes can be found later.

## What CI runs

A pull request runs what its change needs, not all of CI. `scripts/ci-plan.mjs` decides from the
table in `scripts/verify-plan-areas.mjs`, the one `pnpm verify:plan` prints:

- `conventions` always runs. A change to the paths on the documentation-only list alone (the
  `ignored` list of the `changes` job in `ci.yml`) runs nothing else; other documentation, such as
  a README or [Operations](OPERATIONS.md), still runs `check`.
- The other jobs, and the web and service builds, run when the change touches their paths. The
  forge suites (the `contracts` job) run only for a Solidity change, the Anvil suites (the `anvil`
  job) for any change to the contracts or to code that talks to the chain. The `web-live` job runs
  the website against the real local stack in a browser (`pnpm test:browsers:live`) for a change to
  the site, to the services and their packages, or to the contracts they deploy.
- The `check` job runs every step of `pnpm check` with a selection of the unit test files
  (`pnpm check:changed --ci`): the typechecks, `pnpm lint` over all of `tests/` (it is
  type-aware, so a change under `packages/` can break a test that did not change), the contract
  sizes and the package boundaries, whatever changed, and the test files that reach a changed path
  through imports, spawned scripts, paths named in the code and the compiled contracts they read,
  plus the ones whose inputs that graph cannot see (`alwaysRunTests` in
  `scripts/check-changed-select.mjs`).
- A full run does not select. The `check` job runs the other steps of `pnpm check`, and the
  `unit-tests` job runs `pnpm test` in parallel parts, each on its own runner: node's
  `--test-shard`, every n-th file of the sorted list, so a new test file needs no edit. `ci-ok`
  passes a full run only when every part passed. `tests/ci-workflow.test.ts` holds the parts to
  the whole suite and `tests/check-changed.test.ts` holds the two jobs to the `check` script.
  Locally `pnpm check` and `pnpm test` run in one piece.
- The `browsers` job runs `pnpm test:browsers` in parallel parts too, each on its own runner:
  Playwright's `--shard`, which splits the list of tests evenly. `tests/ci-workflow.test.ts` holds
  the parts to the whole suite. The GitHub Pages export is built and checked in the `check` job.
- A browser test runs in six projects: three browsers, each opening pages at a desktop and at a
  mobile size. A test that sets a page size of its own before anything else has the tag `@own-size`
  and runs in the desktop projects only, because its mobile run would be the same run again.
  `scripts/check-own-size.ts` finds those tests, and `tests/repo-conventions.test.ts` compares them
  with Playwright's own list: no other test may be missing from a project. It also holds that the two
  projects of a browser differ in the page size and in nothing else.

The change is everything the pull request would bring to `main`: the diff from its merge base with
`main`, whatever branch it is based on. A stacked pull request therefore runs what its whole stack
needs, not only what its own commits touch, because retargeting it to `main` starts no new run.

Everything runs in full when the change is uncertain: the workflow, the composite actions, a
manifest, the lockfile, a root TypeScript configuration, a runtime pin, `.gitattributes` or the
plan's own scripts changed; a path no row knows (`eslint.config.mjs` and the scripts of the
[static checks](#static-checks) are such paths); a diff that cannot be read or is empty; or a
failed plan. A push to `main` is always complete, and so is a manual run (Actions > Blink checks
> Run workflow, on any branch): start one when a selection worries you. It does not gate the pull
request: GitHub does not count a manual run as its required check, and the run tests the branch
head, not the merge with `main`. Read its result yourself.

So a selection can miss, and the push run on `main` is where a miss shows (Pages does not deploy
from a red run). When it is red after the pull request run was green, fix it forward. Then, if the
pull request run had skipped the failing job or test file, the plan missed: add the path to its
row, or the test to `alwaysRunTests`, with a test that fails without the addition, in its own pull
request. A flaky or already red test is not a miss of the plan; treat it as below.

## After a deploy

The `walk` job of `.github/workflows/pages.yml` goes through the site it just deployed, against the
real API, as a visitor does (`pnpm walk:site`): home, the markets, one market, its creator's
dashboard, the docs, on a desktop and on a phone. It waits until the deployed build is served. It
compares the markets, their order, and the consensus and close time of one with what the API answers
at that moment, and fails on a page that could not read something, on a broken request and on an
uncaught error. Other figures are for whoever looks: the video and the screenshots are in the
artifacts `site-walk-desktop` and `site-walk-phone` whether it passes or not. It only reads, and it
gates nothing: the change is already merged. The `web-live` job takes the same steps
(`tests/site-walk/walk.ts`) over the local stack on the pull request, so a changed label or page
that the walk has to follow is red there first. There the site and the API are of one commit: that
the site still takes what the deployed API answers shows only after the deploy.

Whoever merged looks at the screenshots, also of a green walk. For a red one, its log names the
step, the broken requests and the API's health:

- The merge broke the site for visitors: open a pull request that reverts it at once, with the walk's
  evidence, and leave the merge to the owner. The fix follows in its own pull request.
- The merge broke something small: fix it forward.
- The API, the network or the walk itself failed: report or fix that. Reverting the site would not help.
  A 429 is the API's limit on reads from one address. A re-run is for the newest deploy only: the
  build of an older one is no longer served.

## Which test to write

Running the change matters most. Among tests, prefer the kind that is hard to fool:

- **End to end.** A real user flow through the real system: either the feature works or it does
  not. Here: the Playwright suites (`tests/browser`), the website against the real local stack
  (`pnpm test:browsers:live`), the local alpha (`pnpm alpha:local`), the Anvil suites
  (`tests/anvil`), the walk of the deployed site (`pnpm walk:site`) and the autonomous drill. Write
  one for a new flow or a changed page, route or role.
- **Property.** A statement that must never fail, tried against generated inputs: a round trip
  (encode then decode), an invariant (the ledger stays solvent), idempotency (a retry changes
  nothing), equivalence (the fast path equals the plain one). Here: the Foundry fuzz and
  invariant tests (`ProtocolInvariantTest`, also run on fixed seeds) and
  `pnpm q13:invariants`. Write one for money, rounding, parsing and anything a caller can repeat.
- **Differential.** Two implementations of one rule on the same inputs. Here: the exact and the
  integer engine of the mechanism model against each other and against recorded outputs
  (`tests/mechanism-model-vectors.test.ts`), and the frozen ABI of a deployed generation
  against its manifest (`tests/protocol-abi-generations.test.ts`). Write one for a rewrite, a
  migration or a second implementation, and list every intended difference in the test.

A unit test is still right for a small pure function. It is not evidence that a feature works.

## When a check fails

- Fix the cause. Never make a check pass by weakening it: no skipped or deleted test, no sleep,
  no retry until green, no looser assertion, no narrower trigger.
- A flaky test is a bug. Find the root cause. If it cannot be found, delete the test in its own
  pull request and write down why and what is now untested; a test nobody trusts teaches
  everyone to run it again.
- Three rounds. If the same check still fails after three attempts to fix the cause, stop and
  bring in a person, with what was tried and what was seen. This holds for an agent and for a
  person working alone.

## A change cannot change its own judge

The checks are the paths under "Checks" in [CODEOWNERS](../.github/CODEOWNERS): the CI workflows
and actions, CODEOWNERS itself, the pull request template, `REVIEW.md`, `.coderabbit.yaml`,
`.claude/` except its skills, `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, this page,
`docs/AGENT_PROCESS.md`, `scripts/check-*`, `scripts/verify-plan*`,
`scripts/ci-plan.*`, `scripts/reliability-checks.*`, `scripts/review-checks.mjs`,
`scripts/claude-review*`, the tests that guard them, `eslint.config.mjs` and the Playwright
configuration. The skills under `.claude/skills/` are how-to guides: they are fixed in the pull
request that finds them wrong.

`pnpm-workspace.yaml` has a code owner and is not a check: `tests/repo-conventions.test.ts` holds
which settings it may have, and that `allowBuilds` names no dependency by a path, git or a URL, so
an `allowBuilds` or `packages` edit rides with its dependency change.

`package.json` has no code owner either, so that a dependency change does not wait for one.
`tests/repo-conventions.test.ts` holds the text of the `package.json` scripts, in the root and in
the workspace packages, that a step of a workflow or of the setup action calls with `pnpm` written
out, and of those they call, within the limits below. It refuses install scripts in every package,
and pre and post scripts of the called ones. It also refuses a
YAML or JSON5 package manifest (package.yaml, package.json5) and a binding.gyp, which pnpm reads or
builds on an install.
The `conventions` job runs that file with `NODE_OPTIONS` and `NODE_TEST_CONTEXT` removed, since
under them a test run can skip its tests and pass.

The guards also refuse:

- in every workflow and in the setup action: the variables `NODE_OPTIONS`, `NODE_TEST_*`,
  `BASH_ENV`, `BASH_FUNC_*`, `PATH`, `SHELLOPTS`, `BASHOPTS`, `LD_PRELOAD`, `pnpm_config_*` (in any
  case) and `ACTIONS_ALLOW_UNSECURE_COMMANDS`, under any `env` or written as `NAME=` or `NAME+=` in a
  run script; `-S` or `--split-string` among the own options of `env` in a run script (after a substitution, a
  redirection or a backslash, the whole command is read as its options); an `env`, a container or a service that cannot be read because it is an expression; an
  environment option (`-e`, `--env`, `--env-file`) in a container's or a service's `options`, read
  as words that only double quotes group, which is how we read the runner's source (not run); and a
  step or a value that names `GITHUB_ENV`, `GITHUB_PATH`, `github.env`, `github.path`, `::set-env`
  or `::add-path`;
- in every workflow: `defaults`, a step's `shell`, and a token that may write checks or statuses,
  or no stated `permissions`;
- in a step or script that mentions `pnpm`, comments and quoted text included: `working-directory`
  on the step; `cd` or `pushd`; `-C`, `-D` or `--chdir` among the own options of an `env` or `sudo` command
  anywhere in the script (read the same way); `-C`, `-D`, `--chdir`, `-execdir` or `-okdir` before `pnpm` in one command; pnpm under
  `pnpm exec`; an option other than `--filter <package>`; and a form that runs no script of the
  package (`pnpm audit`), apart from `exec`, `install`, `store` and `--version`;
- in `ci.yml`: a planned job that needs any job but `changes`.

They read text, so they cannot see everything:

- A file that CI runs (a script, a configuration) is not held, only the call to it, nor are the
  `pnpm` calls inside it. It can write
  `BASH_ENV` or `PATH` for the later steps, preload code or change directory, and so silence the
  guards in the same pull request. Review is the stop there.
- The guards read the text of the steps. Shell text that the shell or another program unpacks or builds (an
  escape other than `\n`, `\r`, `\t`, `\x0a` and `\012`, `eval`, a variable that holds a command,
  a name written in pieces, brace expansion or `$'…'` quoting that builds an option or a name, a
  separator inside `$(…)`, or a quoted one or a redirection's `&` in a command other than `env`
  or `sudo`) is not held. Such an edit is still a workflow change, which the code owner reviews, and
  `tests/ci-workflow.test.ts` holds the command of every `ci.yml` step without an id and runs the
  two with one.
- A directory changed in another way is not seen: by a sourced file or a function, or by a
  wrapper's option that is not listed above (`unshare --wd`).
- Other variables are not read, though some change what a tool runs. Nor is one of the names above
  when a script sets it without `NAME=` (`read`, `printf -v`, `export NAME` of a value set
  elsewhere) or a file that CI runs sets it.
- Only `pnpm` calls are followed to a script's text: not `npm run` or `node --run`.
- A container image can carry variables of its own.
- A step with another token, from the repository's secrets, could still report a `ci-ok`.
- A top-level `defaults.run.shell` in `ci.yml`, or any edit that stops the guard tests from running,
  is red locally but not in the CI run it poisons. The code owner's approval of `ci.yml` and the
  setup action is the stop there.

- A change to a check goes in its own pull request, apart from any code the check judges.
- Three edits under those paths are not such a change, and ride with the change that causes them:
  taking an entry out of an allowlist, or lowering its count, when the change removes what the
  entry listed; following a rename, of a file or of a test, in an allowlist, a trigger or
  CODEOWNERS; and, when a change moves the `@playwright/test` version, moving the image tag of the
  `browsers` and `web-live` jobs in `.github/workflows/ci.yml` and of the `walk` job in
  `.github/workflows/pages.yml` to it in the same pull request
  (`tests/ci-workflow.test.ts` ties the two). CODEOWNERS still asks the owner to approve that pull
  request. Adding an entry, raising a count or widening what a rule lets pass is a change to a
  check.
- That pull request shows the check failing on a deliberate violation. An agent gets it reviewed
  and `ci-ok` green, then stops and hands it to the code owner, who merges it. When the owner is
  also the author, GitHub cannot take their approval, so they merge with the admin bypass after
  the recorded review.
- A review uses the review guide and the reliability list of the base branch, not the copies in
  the pull request. When a pull request changes `scripts/reliability-checks.mjs` or
  `scripts/review-checks.mjs`, run the base branch's command on it: from a checkout of the base,
  after `pnpm install --frozen-lockfile` there,
  `node scripts/review-checks.mjs --cwd <the pull request's checkout>`.
- An approval belongs to a commit. GitHub dismisses an approving review when a commit is pushed
  after it (the branch rules do this). An agent's review is text in the pull request, which
  nothing dismisses: it names the commit it read, and whoever merges confirms that the head is
  still that commit.

## A new gate starts in observe mode

A new blocking check first runs without blocking: it reports what it would have refused, in the
CI log or in the pull request. Read those reports over at least ten pull requests, fix the false
positives, then make it blocking in a pull request that links the reports. A gate that turns out
to block correct work goes back to observe mode first and is repaired second.

One exception. A check that judges nothing (an exact comparison with no heuristic: each finding is
a fact about what is written) and passes on the whole tree when it is added, apart from the
exceptions it lists by name with a reason, may block at once. A check that judges by shape,
inferring what code does or what a word means, observes first.

## Review

- One reviewer who is not the author, tuned by [REVIEW.md](../REVIEW.md). A second reviewer on
  top is not the way to find more; improving the guide is. The automatic first pass
  (`.coderabbit.yaml`) is advice, not the approval.
- So is the review by Claude that the `claude-review` label asks for
  (`.github/workflows/claude-review.yml`; CONTRIBUTING.md says for which changes). It reads the
  code with `main`'s copy of the guide and runs nothing. It needs the repository secret
  `ANTHROPIC_API_KEY`; without it, or when a review reaches its spending limit, the run fails and
  leaves no comment, and no merge waits for it. It does not run for a fork, nor while
  the pull request conflicts with its base, and a branch cut before the workflow existed runs it
  only once its base has the file. A script of ours (`scripts/claude-review`) runs it with the
  Claude Agent SDK, not the Claude Code GitHub Action: the monthly API credit of a Claude plan
  pays for the SDK and [not for the action](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans).
  The log of each run says what it cost. A change to the workflow or the script is tried with the
  label on its own pull request.
- Rounds build on each other: the second round gets the first round's findings and the fixes,
  and checks those and what the fixes touched. At most two rounds; an Important finding still
  open after the second goes to a person. Only an Important finding starts a round: a Nit is
  fixed along the way or recorded, and the one look at a Nit-only push after an approval is not
  a round ([AGENT_PROCESS.md](AGENT_PROCESS.md)).
- A finding is **Important** (fixed before the merge), **Nit** (fixed or recorded) or
  **Pre-existing** (not caused by this change: an issue, not a blocker). REVIEW.md defines them.
- When a check or a code owner pulls in a reviewer, it says why, so the reviewer does not have to
  work it out from the diff. `pnpm review:checks` prints the trigger of every item.

## Reliability checks

[`scripts/reliability-checks.mjs`](../scripts/reliability-checks.mjs) is the list of lessons from
past bugs. Each item has a trigger read from the diff (paths, and sometimes a pattern in the added
or removed lines), a check phrased as a question with the evidence that answers it, and the pull requests or
issues behind it. `pnpm review:checks` prints only the items a change triggers, usually none to
seven, so nobody has to remember past failures. The author answers each in the pull request; the
reviewer checks the answers.

## A miss becomes a rule

When a bug reaches `main`, a reviewer catches what the checks should have, or a change is
reverted, ask which step above should have caught it, and add the lesson at the lowest step that
can hold it:

1. A test or a lint in `pnpm check` (best: it cannot be forgotten).
2. A reliability check, when it needs judgment but has a trigger.
3. A line in REVIEW.md, when it has no trigger.
4. A line in AGENTS.md or CONTRIBUTING.md, only for what no check and no review can see.

A lesson qualifies when the same failure showed in two pull requests or issues, or in one serious
bug, and it can be recognised from a diff. It names its sources. Before adding it, try to
disprove it: would it have fired on the changes that were fine? The rule is added in its own pull
request, which the code owner approves.

## Rules are pruned

Checks, lists and instruction files only grow unless someone cuts them. When a milestone closes,
and at least once a quarter, the maintainer:

- removes a prose rule that a check now enforces, and a reliability item whose failure a test
  now catches;
- removes or narrows an item that fires often and never finds anything;
- deletes tests that duplicate another and records for each slow suite whether it still earns its
  time;
- reviews the reviewers: how many merged changes needed a revert or a fix right after, how many
  findings came only after the merge, and which step missed them.

## Static checks

Rules that a machine reads before a reviewer does. "Blocks" fails `pnpm check`; "observes" only
reports, as a new gate that judges by shape does (above). Each existing exception is named, with a
reason, next to its rule, and those lists only shrink.

A pull request is held to the blocking rules too: its `check` job runs `pnpm lint` whatever
changed, the `conventions` job runs `tests/repo-conventions.test.ts`, and the other tests named
below run when the change reaches what they read
([what CI runs](#what-ci-runs)).

| Rule | Where | Mode |
| --- | --- | --- |
| No focused test; a skip, `todo` or expected failure only when listed | `tests/repo-conventions.test.ts` | Blocks |
| Fixed waits and retries in tests | `tests/repo-conventions.test.ts` | Observes |
| A browser test runs in every project, unless it sets its own page size before anything else (`@own-size`) | `tests/repo-conventions.test.ts` | Blocks |
| A browser test that does so without the tag, and so runs twice the same | `tests/repo-conventions.test.ts` | Observes |
| Scripts, tests and images run the Node version in `.nvmrc` | `tests/toolchain.test.ts` | Blocks |
| Paths and line numbers named in Markdown exist (plans and specs excepted), and paths named in the reliability checks' text | `tests/repo-conventions.test.ts` | Observes |
| Reliability triggers and CODEOWNERS patterns match files that exist | `tests/repo-conventions.test.ts` | Blocks |
| The error reference lists every error status the HTTP contracts and the running app give | `tests/api-error-reference.test.ts` | Blocks |
| The error reference names every status and code the API's sources spell out | `tests/api-error-reference.test.ts` | Observes |
| A pull request's title and description | `.github/workflows/pr-description.yml` | Observes, not part of `ci-ok` |
| In tests: a promise nothing waits for, a write to `process.env`, an empty test, an assertion that cannot fail | `pnpm lint` (`eslint.config.mjs`) | Blocks |
| In tests: an unseeded property, a catch that drops the error, a test with no visible assertion | `pnpm lint` | Observes |
| actionlint over the workflows, without shellcheck | `tests/workflow-lint.test.ts` | Observes |

The blocking rules count as exact (the exception above) on these terms. The focus and skip rule
takes `test`, `it`, `describe` and `suite` in a test file for test functions, and refuses options
it cannot read instead of guessing what they hold (not those of a call of `use`, `extend` or
`configure` with one argument, which takes fixtures or settings and cannot skip or focus a test).
The two promise rules take the type checker's
verdict. The `@own-size` rule refuses every test it cannot read as one that sets its size first; the
test then runs in both sizes, as it does without the tag. The observing ones judge: what a wait is for, which words are a path, whether a seed is
fixed, which calls answer a request, and, for actionlint, another project's lists of what exists.

- An observing rule of a test writes `OBSERVE <rule>` to the log and, on GitHub, to the job summary.
  It blocks once its mode in the file named above says so.
- Making the description check blocking takes two steps: set its mode to `enforce` in
  `scripts/check-pr-description.ts`, and require its `report` job in the branch rules, since
  `ci-ok` cannot wait for another workflow. It would then stay red until the review of the head is
  recorded in the description.
- pnpm fetches the pinned Node into its store on the first install, whatever Node the machine
  has, so a cold store (a CI runner without a cache, an image build) needs
  nodejs.org once. Without access to it the install fails after retries, with warnings that name
  the URL.
- The lockfile records no musl build of that Node (resolving one asks
  unofficial-builds.nodejs.org), so a musl base image, which no image here is, would need the
  entry regenerated.
- `tests/workflow-lint.test.ts` downloads actionlint from GitHub once.

What these rules do not see, so that nobody takes them for more than they are:

- Focus and skip: a computed member (`test[k]`); a test function held deeper than one array element
  or object property (`a[0].only`, `o.a.run.only`), put into a property after the object was
  declared, taken out of an object by destructuring, or handed to a parameter; an options object
  given `skip` after it was declared; `only`, `skip` or `todo` re-exported by a local module and
  called under that name; a helper that is handed the test context and calls `skip()` on
  it; an early `return` in a test; and a test declared under an `if`. A test function that a helper
  builds in another way than an alias, `extend` or `mergeTests` is known only by the names `test`,
  `it`, `describe` and `suite`.
- Empty tests: a subtest with no function written in the call (`t.test("a")`, or a body passed by
  name) in a helper or behind a wrapper, and one there on a context under another name than `t` or
  `context`.
- Environment writes: one made to a parameter that is handed `process.env`, to a value that is only
  sometimes the environment (`env ?? process.env`), through a name that was also given some other
  value (when the use and every write are in one function, only the writes before the use count, if
  there are any, going by position in the text: after `let e = {};`, a loop that writes through `e`
  and only then assigns it `process.env` passes; otherwise every write counts, so a copy assigned
  anywhere passes it), through an array element or an object property that holds the environment,
  through a `process` got from `require` or `import()`, and through another name for `loadEnvFile`.
- Promises: a stored one that is never read is refused only when it is `assert.rejects` or
  `doesNotReject` put straight into a variable, and is not exported (an exported one that nobody
  awaits passes). An async callback handed to a parameter that ignores what it returns
  (`[1].forEach(async …)`) passes: the lint rule for that, `no-misused-promises`, also refuses the
  async request handlers of the tests' HTTP servers.
- Dropped errors: a handler passed by name, and a `then` whose rejection handler answers with a
  value or whose result is kept.
- Assertions that cannot fail: one on a variable that holds a constant, a value compared with
  itself, and `notEqual` on constants.
- Documented paths: not read are fenced blocks, and in backticks a span that holds a space, a quote,
  `<`, `>`, `(`, `$`, `|`, `=` or `…` (so a dead route-group path such as
  `apps/web/app/(gone)/page.tsx` passes); a URL, a route or package name (a leading `/` or `@`);
  anything through `node_modules/`; a name with no directory that starts with `.`, `*` or `-` (a
  kind of file, or the end of a range of names); and a name with an unknown extension or none, unless
  its first directory is a tracked top-level one, `.` or `..` (`gonedir/sub`, `gonedir/x.py` and
  `Dockerfile.gone` pass). A `ref:path` whose ref has no `/` reads as a URL, so `main:` paths are not
  checked. A file of another repository or inside a dependency, a build output or a branch name
  written as a bare path can be reported: write it with its real prefix or as a command.
- Documented paths: a directory listed only in a checkout's local git excludes makes the files below
  it count as not ignored there, even when a `.gitignore` of the repository covers them (CI has no
  such file).
- Allowlists: a skip is listed by its test's title and a write by its variable's name, so a change
  of the skip's condition, or a swap between two findings of one name (every computed name is
  written `[expression]`), passes. Waits, retries and dead paths are only counted per file.

## What is not enforced yet

Stated so that nobody assumes more than there is:

- The pull request template asks for the evidence; the check that reads it only reports, and it
  cannot tell whether a result is true.
- `package.json` defines what `pnpm check` and `pnpm test` run, and is not among the checks: a
  change to those scripts is caught by review, not by an owner rule.
- A reliability trigger reads paths and changed lines only. It cannot see a rule that moved to a
  file it does not name.
- `pnpm review:checks` is run by the author and the reviewer; CI does not run it.
- The browser suites (`tests/browser`) retry once in CI. A test that passes only on the retry is
  reported as flaky and is handled as one. The website test against the real local stack
  (`pnpm test:browsers:live`) does not retry.
- The autonomous drill and the image smoke test do not run per pull request.
- The walk of the deployed site sees a fault only once visitors can. It follows one path, in Chromium,
  and has no wallet.
- A pull request runs a selection. A path built at run time that neither the test selection nor the
  table can see is caught only by the push run on `main`.
