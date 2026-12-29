# Review guide

These checks add to the usual correctness pass and never replace it. Review every changed area with
the same care, including the website, docs output and scripts. Report a finding only with a concrete
failure: the input or state, and what goes wrong.

## Start from the evidence and the triggered checks

- Read the pull request's "How it was run" and "Verification" sections first. A changed flow
  that nobody ran, or a result with no command behind it, is a finding.
- Run `pnpm review:checks` (the list is `scripts/reliability-checks.mjs`). It prints the lessons
  from past bugs that this diff triggers. Check the author's answer to each one. When the pull
  request changes that list or the command, run the base branch's copy instead
  (docs/VERIFICATION.md).
- A change that weakens a check to pass it (a skipped or deleted test, a sleep, a retry, a looser
  assertion) is Important.
- A new test with no sign that it fails without the change (its output on the code before the
  fix, or a planted fault that turns it red) is Important.
- In a second round, start from the first round's findings and their fixes, not from scratch.
  Rerun the planted faults listed in the pull request: one that was red and is now green is
  Important.

## Look for what is missing

- **Limits.** For every value a caller chooses (deadline, amount, count, size), ask what happens at
  the largest value the code accepts. Report a missing maximum when one caller can hold a shared
  resource or block others.
- **Deadlines.** When a change starts a new phase, add up every step that must finish before the
  final deadline, including waiting windows, not only the next step.
- **Money paths.** For every role that locks or earns funds, follow the funds back out: redeem,
  claim, withdraw, refund. Report a role that can put funds in but never takes them out.
- **Exposure counters.** When a cap sums records by status, check each later status too. A record
  that leaves the counted status while the risk is still open makes the cap too loose.

## Read the other side of each call

- When off-chain code sends a transaction, open the contract function. Check what it does when there
  is nothing to do: a call can succeed, pay zero and emit no event. Do not accept a successful
  receipt alone as proof of the effect.
- When a dry run or preflight guards a transaction, compare it with every revert in the target
  function or constructor.

## Every output of a change

- When a change alters how something is produced (a base path, a format, a URL), list every other
  output made from the same source, such as HTML, raw files, copied text and feeds. Check that each
  one got the same change.

## Agents and other loops

- Follow a permanently failing item through several ticks. Report it when the same item is picked
  again forever, or when it keeps a slot that blocks other items.
- When a cursor or "done" mark moves forward, ask what is lost if the read was early, partial, or
  from a lagging or reorganized node.
- When a cached or batched path replaces a cold one, check that both give the same result, also when
  a budget is exactly used up.

## Severity

- **Important:** wrong money movement or market result, a blocked user or role, lost data, a leaked
  secret, or work that anyone can trigger without a limit. An authorization bypass, even when no
  funds or data are lost. Also a public page, link or feature that does not work for users, and a
  deployment or transaction sequence that can fail halfway.
- **Nit:** style, wording, invalid markup with no visible effect, and test-only robustness.
- **Pre-existing:** a real problem that this change did not cause or make worse. Report it for an
  issue; it does not block this pull request.
- Do not report a limit that code comments or `docs/` described as intended before this change,
  unless the change makes it worse. Text that the change itself adds is not proof of intent. Still
  report an Important failure that the text does not mention.
